/**
 * Drives the real WASM engine (pkg/, rebuilt with `node scripts/build-wasm.mjs`) against a fake
 * VoipHost and checks the stanzas it puts on the wire. No relay is dialed and no live WhatsApp
 * server is involved: this checks the bridge, not the protocol.
 */
import assert from 'node:assert/strict'
import { before, test } from 'node:test'
import {
	type BinaryNode,
	decodeBinaryNode,
	encodeBinaryNode,
	getAllBinaryNodeChildren,
	getBinaryNodeChild,
	getBinaryNodeChildren
} from 'baileys'
import type { HostCallKeys, VoipHost } from '../src/host.js'
import { loadEngine, type WasmModule } from '../src/wasm.js'

const OWN_LID = '888:3@lid'
const OWN_PN = '999:3@s.whatsapp.net'

interface FakeHost extends VoipHost {
	sent: BinaryNode[]
	encrypted: { devices: string[]; policy?: string }[]
	/** Resolves the ack waiter for `id` with `node`. */
	answer(id: string, node: BinaryNode): void
	nextSent(): Promise<BinaryNode>
}

function fakeHost(): FakeHost {
	let counter = 0
	const waiters = new Map<string, (bytes: Uint8Array) => void>()
	const sentWaiters: ((node: BinaryNode) => void)[] = []
	const sent: BinaryNode[] = []
	const keysFor = (devices: string[]): HostCallKeys => ({
		deviceKeys: devices.map(jid => ({ jid, type: 'msg', ciphertext: Uint8Array.of(1, 2, 3) })),
		ringDevices: devices
	})
	const host: FakeHost = {
		sent,
		encrypted: [],
		ownLid: () => OWN_LID,
		ownPn: () => OWN_PN,
		isConnected: () => true,
		generateRequestId: () => `req.${++counter}`,
		namespaceAlias: async () => undefined,
		learnIdentity: async () => {},
		resolvePeer: async jid => jid.replace(/:\d+@/, '@'),
		prepareKeys: async peer => keysFor([peer.replace('@', ':1@')]),
		userDevices: async users => users.flatMap(user => [user.replace('@', ':1@'), user.replace('@', ':2@')]),
		groupParticipants: async () => ['111@lid', '222@lid', '888@lid'],
		async encryptForDevices(devices, _plaintext, policy) {
			host.encrypted.push({ devices, policy })
			return keysFor(devices)
		},
		decrypt: async () => new Uint8Array(32),
		readToken: async () => undefined,
		issueToken: async () => {},
		async sendNode(bytes) {
			const node = await decodeBinaryNode(Buffer.from(bytes))
			sent.push(node)
			sentWaiters.shift()?.(node)
		},
		watchAck(id) {
			let cancel!: () => void
			const promise = new Promise<Uint8Array>((resolve, reject) => {
				waiters.set(id, resolve)
				cancel = () => {
					waiters.delete(id)
					reject(new Error('cancelled'))
				}
			})
			promise.catch(() => {})
			return { promise, cancel }
		},
		answer(id, node) {
			const resolve = waiters.get(id)
			assert.ok(resolve, `nothing waits for ${id}`)
			waiters.delete(id)
			resolve(Uint8Array.from(encodeBinaryNode(node)))
		},
		nextSent() {
			return new Promise(resolve => sentWaiters.push(resolve))
		},
		dialRelay: async () => {
			throw new Error('no relay in smoke tests')
		}
	}
	return host
}

function within<T>(promise: Promise<T>, ms = 5_000): Promise<T> {
	return Promise.race([
		promise,
		new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms).unref())
	])
}

let VoipEngine: WasmModule['VoipEngine']
before(async () => {
	VoipEngine = (await loadEngine()).VoipEngine
})

test('a 1:1 video call sends an offer with a video child and keys for the peer device', async () => {
	const host = fakeHost()
	const engine = new VoipEngine(host)
	const placing = engine.call('1234@lid', true, 20)
	const offer = await within(host.nextSent())
	assert.equal(offer.tag, 'call')
	assert.equal(offer.attrs.to, '1234@lid')
	const action = getBinaryNodeChild(offer, 'offer')
	assert.ok(action, 'an <offer>')
	assert.ok(getBinaryNodeChild(action, 'video'), 'a video offer carries <video>')
	const call = await within(placing)
	assert.equal(call.peer, '1234@lid')
	assert.ok(['calling', 'ringing'].includes(call.phase()))
	assert.equal(call.groupState(), undefined)
	await within(call.terminate())
	engine.disconnect()
})

test('an audio call has no video child', async () => {
	const host = fakeHost()
	const engine = new VoipEngine(host)
	const placing = engine.call('1234@lid', false)
	const offer = await within(host.nextSent())
	assert.equal(getBinaryNodeChild(getBinaryNodeChild(offer, 'offer'), 'video'), undefined)
	const call = await within(placing)
	await within(call.terminate())
	engine.disconnect()
})

test('a group call sends a call-scoped offer listing every target device', async () => {
	const host = fakeHost()
	const engine = new VoipEngine(host)
	const placing = engine.groupCall(['111@lid', '222@lid'], undefined, false)
	const failed = assert.rejects(placing, /503|rejected|ack/i)
	const offer = await within(host.nextSent())
	assert.equal(offer.tag, 'call')
	assert.match(offer.attrs.to!, /^[0-9a-f]{32}@call$/)
	const action = getBinaryNodeChild(offer, 'offer')
	assert.ok(action, 'an <offer>')
	assert.equal(getBinaryNodeChild(action, 'silence'), undefined)
	assert.equal(action.attrs['call-creator'], OWN_LID)
	const users = getBinaryNodeChildren(getBinaryNodeChild(action, 'group_info'), 'user')
	const devices = Object.fromEntries(
		users.map(user => [user.attrs.jid, getBinaryNodeChildren(user, 'device').map(device => device.attrs.jid)])
	)
	assert.deepEqual(devices, {
		'888@lid': [OWN_LID],
		'111@lid': ['111:1@lid', '111:2@lid'],
		'222@lid': ['222:1@lid', '222:2@lid']
	})
	// The key is fanned out once the server acks the offer; a refused offer fails the call.
	host.answer(offer.attrs.id!, {
		tag: 'ack',
		attrs: { id: offer.attrs.id!, class: 'call', type: 'offer', error: '503' }
	})
	await within(failed)
	engine.disconnect()
})

test('a group call bound to a WhatsApp group lists its members, with us as the creator', async () => {
	const host = fakeHost()
	const engine = new VoipEngine(host)
	host.groupParticipants = async (group, voiceChat) => {
		assert.equal(group, '120363000000000000@g.us')
		assert.equal(voiceChat, undefined)
		return ['111@lid', '222@lid', '888@lid']
	}
	const placing = engine.groupCallById('120363000000000000@g.us', true)
	const failed = assert.rejects(placing)
	const offer = await within(host.nextSent())
	const action = getBinaryNodeChild(offer, 'offer')
	assert.ok(action)
	assert.equal(getBinaryNodeChild(action, 'silence'), undefined)
	assert.ok(getBinaryNodeChild(action, 'video'), 'a video group offer carries <video>')
	const users = getBinaryNodeChildren(getBinaryNodeChild(action, 'group_info'), 'user').map(user => user.attrs.jid)
	assert.deepEqual(users.sort(), ['111@lid', '222@lid', '888@lid'])
	host.answer(offer.attrs.id!, {
		tag: 'ack',
		attrs: { id: offer.attrs.id!, class: 'call', type: 'offer', error: '503' }
	})
	await within(failed)
	engine.disconnect()
})

test('creating a call link sends <link_create> and parses the ack', async () => {
	const host = fakeHost()
	const engine = new VoipEngine(host)
	const creating = engine.createCallLink('video')
	const request = await within(host.nextSent())
	assert.equal(request.tag, 'call')
	const create = getBinaryNodeChild(request, 'link_create')
	assert.equal(create?.attrs.media, 'video')
	host.answer(request.attrs.id!, {
		tag: 'ack',
		attrs: { id: request.attrs.id!, class: 'call', type: 'link_create' },
		content: [{ tag: 'link_create', attrs: { token: 'AbCdEf123', media: 'video' } }]
	})
	assert.deepEqual(await within(creating), {
		token: 'AbCdEf123',
		media: 'video',
		url: 'https://call.whatsapp.com/video/AbCdEf123'
	})
})

test('previewing a call link parses the creator and waiting room', async () => {
	const host = fakeHost()
	const engine = new VoipEngine(host)
	const previewing = engine.previewCallLink('https://call.whatsapp.com/audio/Tok3n', 'audio')
	const request = await within(host.nextSent())
	assert.deepEqual(getBinaryNodeChild(request, 'link_query')?.attrs, { token: 'Tok3n', media: 'audio' })
	host.answer(request.attrs.id!, {
		tag: 'ack',
		attrs: { id: request.attrs.id!, class: 'call', type: 'link_query' },
		content: [
			{
				tag: 'link_query',
				attrs: { token: 'Tok3n', media: 'audio', link_creator: '555@lid' },
				content: [{ tag: 'waiting_room', attrs: { enabled: '1', is_admin: '0' } }]
			}
		]
	})
	assert.deepEqual(await within(previewing), {
		token: 'Tok3n',
		media: 'audio',
		creator: '555@lid',
		waitingRoomEnabled: true,
		isAdmin: false
	})
})

test('a call link of the wrong media is refused before anything is sent', async () => {
	const host = fakeHost()
	const engine = new VoipEngine(host)
	await assert.rejects(engine.previewCallLink('https://call.whatsapp.com/video/Tok3n', 'audio'), /invalid call-link/)
	await assert.rejects(engine.createCallLink('screen'), /audio or video/)
	assert.equal(host.sent.length, 0)
})

test('ingest reports who owns the ack and surfaces nothing for a stanza it cannot use', async () => {
	const host = fakeHost()
	const engine = new VoipEngine(host)
	const stanza: BinaryNode = {
		tag: 'call',
		attrs: { from: '1234:1@lid', id: 'stanza-1', t: '1700000000' },
		content: [{ tag: 'terminate', attrs: { 'call-id': 'unknown-call', 'call-creator': '1234:1@lid' } }]
	}
	const result = await engine.ingest(encodeBinaryNode(stanza))
	assert.equal(result.ack, 'host')
	assert.deepEqual(result.controls, [])
	assert.ok(Array.isArray(result.notices))
})

test('voice chat starts silently with a complete large roster or explicit targets', async () => {
	for (const targets of [undefined, ['111@lid']]) {
		const host = fakeHost()
		host.groupParticipants = async () => [
			...Array.from({ length: 40 }, (_, i) => `${i + 100}@lid`),
			'888@lid',
			'888:2@lid',
			'100@lid'
		]
		const engine = new VoipEngine(host)
		const failed = assert.rejects(engine.voiceChat('123@g.us', targets), /503/)
		const request = await within(host.nextSent())
		host.answer(request.attrs.id!, {
			tag: 'ack',
			attrs: { id: request.attrs.id!, class: 'call', type: 'offer', error: '503' }
		})
		await within(failed)
		const offer = getBinaryNodeChild(request, 'offer')
		assert.ok(offer)
		assert.equal(offer.attrs.lightweight, '1')
		assert.equal(offer.attrs['group-jid'], '123@g.us')
		assert.deepEqual(
			getAllBinaryNodeChildren(offer).map(child => child.tag),
			['audio', 'silence', 'net', 'group_info']
		)
		assert.equal(getBinaryNodeChild(offer, 'silence')?.attrs.reason, 'vc_init')
		const group = getBinaryNodeChild(offer, 'group_info')
		assert.deepEqual(
			getBinaryNodeChildren(group, 'user').map(user => user.attrs.jid),
			['888@lid', ...(targets ?? [])]
		)
		assert.equal(group?.attrs.phash, targets ? undefined : '1:d8/ihi2E')
		engine.disconnect()
	}
})

test('the WASM engine requests the complete roster only for a whole-group voice chat', async () => {
	const host = fakeHost()
	const requests: [string, boolean | undefined][] = []
	host.groupParticipants = async (group, voiceChat) => {
		requests.push([group, voiceChat])
		return ['888@lid', '111@lid', 'invalid member']
	}
	const engine = new VoipEngine(host)
	await assert.rejects(within(engine.voiceChat('123@g.us')), /invalid group member/)
	assert.deepEqual(requests, [['123@g.us', true]])
	assert.equal(host.sent.length, 0)
	engine.disconnect()
})

test('a missing LID in a large group stops the offer before it is sent', async () => {
	const host = fakeHost()
	host.groupParticipants = async () => [...Array.from({ length: 40 }, (_, i) => `${i + 100}@lid`), '777@s.whatsapp.net']
	const engine = new VoipEngine(host)
	await assert.rejects(within(engine.voiceChat('123@g.us')), error => !String(error).includes('timed out'))
	assert.equal(host.sent.length, 0)
	engine.disconnect()
})

test('a late voice chat wave cannot replace the retained WASM invitation', async () => {
	const host = fakeHost()
	const engine = new VoipEngine(host)
	const deliver = (joinable: boolean, offline = false) =>
		engine.ingest(
			encodeBinaryNode({
				tag: 'call',
				attrs: {
					from: '111@lid',
					id: joinable ? 'invite' : 'wave',
					t: String(Math.floor(Date.now() / 1000)),
					...(offline ? { offline: '1' } : {})
				},
				content: [
					{
						tag: 'offer',
						attrs: {
							'call-id': 'vc',
							'call-creator': '111@lid',
							'group-jid': '123@g.us',
							lightweight: '1',
							joinable: joinable ? '1' : '0'
						},
						content: [
							{
								tag: 'group_info',
								attrs: { 'transaction-id': '7', 'connected-limit': '32', media: 'audio' },
								content: [
									{
										tag: 'user',
										attrs: { jid: '111@lid', state: 'connected' },
										content: [{ tag: 'device', attrs: { jid: '111:1@lid', pid: '4' } }]
									}
								]
							}
						]
					}
				]
			})
		)
	const wave = await deliver(false)
	assert.equal(wave.ack, 'host')
	assert.equal(wave.call.action.announcement, true)
	assert.equal(host.sent.filter(node => node.tag === 'receipt').length, 1)
	await assert.rejects(engine.reject('vc'), /no pending offer/)
	assert.equal((await deliver(true, true)).call.offline, true)
	await assert.rejects(engine.reject('vc'), /no pending offer/)
	assert.equal((await deliver(true)).call.action.announcement, false)
	assert.equal((await deliver(false)).call.action.announcement, true)
	await engine.reject('vc')
	assert.ok(host.sent.some(node => getBinaryNodeChild(node, 'reject')))
	engine.disconnect()
})

test('a lobby query rejects the wrong call and keeps no invitation', async () => {
	const host = fakeHost()
	const engine = new VoipEngine(host)
	const refused = assert.rejects(engine.queryLobby('vc', '111@lid'), /mismatch|call.id/i)
	const node = await within(host.nextSent())
	assert.equal(getBinaryNodeChild(node, 'lobby')?.attrs.query, '1')
	host.answer(node.attrs.id!, {
		tag: 'ack',
		attrs: { id: node.attrs.id!, class: 'call', type: 'lobby' },
		content: [{ tag: 'group_info', attrs: { 'call-id': 'other', 'call-creator': '111@lid', media: 'audio' } }]
	})
	await within(refused)
	await assert.rejects(engine.reject('vc'), /no pending offer/)
	engine.disconnect()
})

test('joinVoiceChat requires an announcement from this connection before it contacts the lobby', async () => {
	const host = fakeHost()
	const engine = new VoipEngine(host)
	await assert.rejects(engine.joinVoiceChat('vc', '111@lid', '123@g.us'), /not an incoming call offer/)
	assert.equal(host.sent.length, 0)
	engine.disconnect()
})
