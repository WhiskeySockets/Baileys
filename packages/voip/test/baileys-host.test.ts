import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import {
	type BinaryNode,
	decodeBinaryNode,
	encodeBinaryNode,
	proto,
	type SignalDataTypeMap,
	type WASocket
} from 'baileys'
import { createVoipHost, tapCallStanzas } from '../src/baileys-host.js'

const peer = '1234@lid'
const pn = '12345@s.whatsapp.net'
const companion = '1234:4@lid'
const hosted = '1234:99@hosted.lid'
const hostedByDevice = '1234:99@lid'
const account = {
	details: Uint8Array.of(1),
	accountSignatureKey: Uint8Array.of(2)
}
const plaintext = new Uint8Array(32).fill(7)

function fakeSocket() {
	const ws = Object.assign(new EventEmitter(), { isOpen: true })
	const ev = new EventEmitter()
	const calls: string[] = []
	const errors: Error[] = []
	const creds: { me: { id: string; lid: string }; account?: typeof account } = {
		me: { id: '999:3@s.whatsapp.net', lid: '888:3@lid' },
		account
	}
	const tokens: Record<string, SignalDataTypeMap['tctoken'] | null> = {}
	const fake = {
		ws,
		ev,
		authState: {
			creds,
			keys: {
				async get(_type: 'tctoken', ids: string[]) {
					return Object.fromEntries(ids.map(id => [id, tokens[id]]))
				},
				async set(data: { tctoken: typeof tokens }) {
					Object.assign(tokens, data.tctoken)
				},
				transactWith<T>(_scope: unknown, work: () => Promise<T>) {
					return work()
				}
			}
		},
		serverProps: { lidTrustedTokenIssueToLid: true },
		async issuePrivacyTokens(jids: string[]): Promise<BinaryNode> {
			calls.push(`issue ${jids.join(',')}`)
			return { tag: 'iq', attrs: { type: 'result' } }
		},
		getStatus: () => 'open',
		generateMessageTag: () => 'request.1',
		onUnexpectedError: (error: Error) => errors.push(error),
		async getUSyncDevices(jids: string[], useCache: boolean, ignoreZeroDevices: boolean) {
			calls.push(`devices ${jids.join(',')} ${useCache} ${ignoreZeroDevices}`)
			return [peer, hosted, companion, hostedByDevice, peer].map(jid => ({ jid }))
		},
		async assertSessions(jids: string[]) {
			calls.push(`sessions ${jids.join(',')}`)
		},
		signalRepository: {
			lidMapping: {
				async getLIDForPN(jid: string): Promise<string | null> {
					calls.push(`lid ${jid}`)
					return null
				},
				async getPNForLID() {
					return pn
				}
			},
			async encryptMessage({ jid, data }: { jid: string; data: Uint8Array }) {
				assert.deepEqual(data, plaintext)
				calls.push(`encrypt ${jid}`)
				return {
					type: jid === peer ? ('pkmsg' as const) : ('msg' as const),
					ciphertext: Uint8Array.of(3)
				}
			},
			async decryptMessage({ jid, type, ciphertext }: { jid: string; type: string; ciphertext: Uint8Array }) {
				calls.push(`decrypt ${jid} ${type}`)
				assert.deepEqual(ciphertext, Uint8Array.of(3))
				return plaintext
			}
		},
		async sendNode(node: BinaryNode) {
			assert.deepEqual(node, offer)
			ws.emit(`TAG:${node.attrs.id}`, ack)
		}
	}
	const sock = fake as unknown as WASocket
	const host = createVoipHost(sock, async () => {
		throw new Error('unexpected relay dial')
	})
	return { fake, sock, host, ws, ev, calls, errors, tokens }
}

const ack: BinaryNode = {
	tag: 'ack',
	attrs: { id: 'request.1', class: 'call', type: 'offer', error: '503' },
	content: [{ tag: 'relay', attrs: {}, content: Buffer.from([0, 127, 255]) }]
}

const offer: BinaryNode = {
	tag: 'call',
	attrs: { id: 'request.1', to: peer },
	content: [
		{
			tag: 'offer',
			attrs: { 'call-id': 'test-call' },
			content: Buffer.from([7, 8, 255])
		}
	]
}

test('prepareKeys asserts sessions and encrypts each non-hosted device with its resulting Signal type', async () => {
	const { host, calls } = fakeSocket()
	const keys = await host.prepareKeys(companion, plaintext)
	assert.deepEqual(calls, [
		`devices ${peer} true false`,
		`sessions ${peer},${companion}`,
		`encrypt ${peer}`,
		`encrypt ${companion}`
	])
	assert.deepEqual(keys.ringDevices, [peer, companion])
	assert.deepEqual(keys.deviceKeys, [
		{ jid: peer, type: 'pkmsg', ciphertext: Uint8Array.of(3) },
		{ jid: companion, type: 'msg', ciphertext: Uint8Array.of(3) }
	])
	assert.ok(keys.deviceIdentity)
	const identity = proto.ADVSignedDeviceIdentity.decode(keys.deviceIdentity)
	assert.ok(identity.details && identity.accountSignatureKey)
	assert.deepEqual(Uint8Array.from(identity.details), account.details)
	assert.deepEqual(Uint8Array.from(identity.accountSignatureKey), account.accountSignatureKey)
})

test('prepareKeys omits the identity for msg-only results and preserves unkeyed ring devices', async () => {
	const { fake, host } = fakeSocket()
	fake.authState.creds.account = undefined
	const keys = await host.prepareKeys(peer, plaintext)
	assert.deepEqual(keys, {
		ringDevices: [peer, companion],
		deviceKeys: [{ jid: companion, type: 'msg', ciphertext: Uint8Array.of(3) }]
	})
})

test('prepareKeys omits the identity for msg-only results even with an account', async () => {
	const { fake, host } = fakeSocket()
	const encrypt = fake.signalRepository.encryptMessage
	fake.signalRepository.encryptMessage = options => {
		if (options.jid === peer) return Promise.reject(new Error('missing session'))
		return encrypt(options)
	}
	const keys = await host.prepareKeys(peer, plaintext)
	assert.deepEqual(keys, {
		ringDevices: [peer, companion],
		deviceKeys: [{ jid: companion, type: 'msg', ciphertext: Uint8Array.of(3) }]
	})
})

test('decrypt supplies the sender device and Signal type to Baileys', async () => {
	const { host, calls } = fakeSocket()
	assert.deepEqual(await host.decrypt(companion, 'pkmsg', Uint8Array.of(3)), plaintext)
	assert.deepEqual(calls, [`decrypt ${companion} pkmsg`])
})

test('watchAck registers before send and preserves the raw reply and binary flag byte', async () => {
	const { host, ws, ev } = fakeSocket()
	const id = host.generateRequestId()
	const waiting = host.watchAck(id)
	assert.equal(ws.listenerCount(`TAG:${id}`), 1)
	ws.emit(`TAG:${id}`, { tag: 'call', attrs: { id } })
	assert.equal(ws.listenerCount(`TAG:${id}`), 1)
	const encoded = encodeBinaryNode(offer)
	assert.equal(encoded[0], 0)
	await host.sendNode(Uint8Array.from(encoded))
	const response = await waiting.promise
	assert.equal(response[0], 0)
	assert.deepEqual(await decodeBinaryNode(Buffer.from(response)), ack)
	assert.equal(ws.listenerCount(`TAG:${id}`), 0)
	assert.equal(ev.listenerCount('connection.update'), 0)
})

test('watchAck cancellation releases the tag, and a socket disconnect releases the next waiter', async () => {
	const { host, ws, ev } = fakeSocket()
	const id = 'cancelled'
	const waiting = host.watchAck(id)
	assert.throws(() => host.watchAck(id), /duplicate/i)
	waiting.cancel()
	assert.equal(ws.listenerCount(`TAG:${id}`), 0)
	assert.equal(ev.listenerCount('connection.update'), 0)
	await assert.rejects(waiting.promise, /cancelled/)
	const next = host.watchAck(id)
	waiting.cancel()
	assert.equal(ws.listenerCount(`TAG:${id}`), 1)
	ev.emit('connection.update', { connection: 'close' })
	await assert.rejects(next.promise, /disconnected/)
	assert.equal(ws.listenerCount(`TAG:${id}`), 0)
	assert.equal(ev.listenerCount('connection.update'), 0)
})

test('resolvePeer normalizes a LID and fetches devices only when the PN mapping is unknown', async () => {
	const { fake, host, calls } = fakeSocket()
	assert.equal(await host.resolvePeer(companion), peer)
	assert.deepEqual(calls, [])
	let mapped = false
	const getUSyncDevices = fake.getUSyncDevices
	fake.getUSyncDevices = async (...args) => {
		mapped = true
		return getUSyncDevices(...args)
	}
	const getLIDForPN = fake.signalRepository.lidMapping.getLIDForPN
	fake.signalRepository.lidMapping.getLIDForPN = async jid => {
		await getLIDForPN(jid)
		return mapped ? peer : null
	}
	assert.equal(await host.resolvePeer('12345:4@c.us'), peer)
	assert.deepEqual(calls, [`lid ${pn}`, `devices ${pn} false false`, `lid ${pn}`])
	calls.length = 0
	assert.equal(await host.resolvePeer(pn), peer)
	assert.deepEqual(calls, [`lid ${pn}`])
})

test('resolvePeer fails if device discovery has no LID mapping', async () => {
	const { host } = fakeSocket()
	await assert.rejects(host.resolvePeer(pn), /no known lid/i)
})

test('tapCallStanzas forwards flagged node bytes and removes only its listener', async () => {
	const { sock, ws } = fakeSocket()
	const forwarded: Uint8Array[] = []
	const existing: BinaryNode[] = []
	ws.on('CB:call', node => existing.push(node))
	const untap = tapCallStanzas(sock, bytes => forwarded.push(bytes))
	ws.emit('CB:call', offer)
	untap()
	ws.emit('CB:call', offer)
	assert.deepEqual(forwarded, [encodeBinaryNode(offer)])
	assert.deepEqual(existing, [offer, offer])
})

test('readToken reads a PN alias under its LID and returns only unexpired tokens', async () => {
	const { fake, host, tokens } = fakeSocket()
	fake.signalRepository.lidMapping.getLIDForPN = async () => peer
	const token = Buffer.from([9])
	tokens[peer] = { token, timestamp: String(Math.floor(Date.now() / 1000)) }
	assert.deepEqual(await host.readToken('12345:4@s.whatsapp.net'), token)

	tokens[peer] = { token, timestamp: '1' }
	assert.equal(await host.readToken(pn), undefined)
})

test('issueToken shares a pending issuance across aliases and respects the stored sender timestamp', async () => {
	const { fake, host, calls, tokens } = fakeSocket()
	fake.signalRepository.lidMapping.getLIDForPN = async () => peer
	await Promise.all([host.issueToken(pn), host.issueToken(peer)])
	await host.issueToken(peer)
	assert.deepEqual(calls, [`issue ${peer}`])
	assert.ok(tokens[peer]?.senderTimestamp)
	assert.deepEqual(JSON.parse(tokens.__index?.token.toString() ?? '[]'), [peer])
})
