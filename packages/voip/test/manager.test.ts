import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import type { BinaryNode, WASocket } from 'baileys'
import { CallStatus } from '../src/call.js'
import { CallManager, type IncomingCall } from '../src/manager.js'
import type { VoipEngine } from '../src/wasm.js'
import type { WireCall, WireIngested } from '../src/wire.js'
import { FakeWasmCall, flush } from './fake-wasm.js'

type Hook = (node: BinaryNode) => Promise<{ ack: 'baileys' | 'handled' }>

class FakeEngine {
	readonly results: WireIngested[] = []
	readonly calls: unknown[][] = []
	readonly created: FakeWasmCall[] = []

	private created_(id: string): FakeWasmCall {
		const call = new FakeWasmCall()
		call.id = id
		this.created.push(call)
		return call
	}

	async ingest(): Promise<WireIngested> {
		const next = this.results.shift()
		assert.ok(next, 'an ingest result is scripted')
		return next
	}

	async call(peer: string, video: boolean, fps?: number) {
		this.calls.push(['call', peer, video, fps])
		return this.created_('out-1')
	}

	async groupCall(targets: string[], group: string | undefined, video: boolean, fps?: number) {
		this.calls.push(['groupCall', targets, group, video, fps])
		return this.created_('group-1')
	}

	async groupCallById(group: string, video: boolean, fps?: number) {
		this.calls.push(['groupCallById', group, video, fps])
		return this.created_('group-2')
	}

	async callLink(link: string, media: string, video: boolean, fps?: number) {
		this.calls.push(['callLink', link, media, video, fps])
		return this.created_('link-1')
	}

	async createCallLink(media: string) {
		this.calls.push(['createCallLink', media])
		return { token: 'tok', media, url: `https://call.whatsapp.com/${media}/tok` }
	}

	async previewCallLink(link: string, media: string) {
		this.calls.push(['previewCallLink', link, media])
		return { token: 'tok', media, creator: '555@lid', waitingRoomEnabled: false, isAdmin: false }
	}

	async accept(callId: string, video: boolean, fps?: number) {
		this.calls.push(['accept', callId, video, fps])
		return this.created_(callId)
	}

	async timeout(callId: string) {
		this.calls.push(['timeout', callId])
	}

	async reject(callId: string) {
		this.calls.push(['reject', callId])
	}

	async rejectCall(callId: string, peer: string, creator: string) {
		this.calls.push(['rejectCall', callId, peer, creator])
	}

	disconnect() {
		this.calls.push(['disconnect'])
	}
}

function setup() {
	const ws = Object.assign(new EventEmitter(), { isOpen: true })
	const ev = new EventEmitter()
	const hook: { handler?: Hook } = {}
	const sock = {
		ws,
		ev,
		authState: { creds: {} },
		signalRepository: { lidMapping: {} },
		logger: { error() {} },
		onUnexpectedError() {},
		setCallStanzaHandler(handler: Hook | undefined) {
			hook.handler = handler
		}
	} as unknown as WASocket
	const engine = new FakeEngine()
	const manager = new CallManager(
		sock,
		{
			dialRelay: async () => {
				throw new Error('no relay')
			}
		},
		() => engine as unknown as VoipEngine
	)
	const errors: unknown[] = []
	manager.on('error', error => errors.push(error))
	/** Feeds one stanza through Baileys' hook, the engine answering with `result`. */
	const feed = (result: Partial<WireIngested>) => {
		engine.results.push({ ack: 'host', notices: [], controls: [], ...result })
		assert.ok(hook.handler, 'the manager registered a call stanza handler')
		return hook.handler({ tag: 'call', attrs: { id: 'stanza' } })
	}

	return { manager, engine, feed, ev, errors }
}

const offer = (callId: string, extra: Partial<WireCall['action']> = {}, wire: Partial<WireCall> = {}): WireCall => ({
	from: '1234:1@lid',
	stanza_id: 's1',
	offline: false,
	notify: 'Alice',
	...wire,
	action: { type: 'offer', call_id: callId, call_creator: '1234@lid', ...extra }
})

test('the engine ack decision goes back to Baileys', async () => {
	const { feed } = setup()
	assert.deepEqual(await feed({ ack: 'engine' }), { ack: 'handled' })
	assert.deepEqual(await feed({ ack: 'host' }), { ack: 'baileys' })
})

test('a failing ingest is reported and leaves the ack to Baileys', async () => {
	const { engine, feed, errors } = setup()
	engine.ingest = async () => {
		throw new Error('boom')
	}
	assert.deepEqual(await feed({}), { ack: 'baileys' })
	assert.equal(errors.length, 1)
})

test('offers ring as IncomingCall with video and group details', async () => {
	const { manager, feed } = setup()
	const ringing: IncomingCall[] = []
	manager.on('incoming', call => ringing.push(call))
	await feed({ call: offer('direct-1', { is_video: true, caller_pn: '5511@s.whatsapp.net' }) })
	await feed({
		call: offer(
			'group-1',
			{ group_jid: '120363@g.us' },
			{
				group: {
					callId: 'group-1',
					callCreator: '1234@lid',
					transactionId: 1,
					media: 'audio',
					connectedLimit: 32,
					joinable: true,
					avUpgradable: true,
					participants: [{ jid: '1234@lid', state: 'connected', devices: [] }]
				}
			}
		)
	})
	assert.equal(ringing.length, 2)
	const [direct, group] = ringing
	assert.equal(direct!.isVideo, true)
	assert.equal(direct!.isGroup, false)
	assert.equal(direct!.callerPn, '5511@s.whatsapp.net')
	assert.equal(direct!.name, 'Alice')
	assert.equal(group!.isGroup, true)
	assert.equal(group!.groupJid, '120363@g.us')
	assert.deepEqual(
		group!.participants.map(participant => participant.jid),
		['1234@lid']
	)
	assert.equal(manager.ringing.size, 2)
})

test('accept({ video }) answers with video and tracks the call; reject() declines through the engine', async () => {
	const { manager, engine, feed } = setup()
	const ringing: IncomingCall[] = []
	manager.on('incoming', call => ringing.push(call))
	await feed({ call: offer('a', { is_video: true }) })
	await feed({ call: offer('b') })
	const call = await ringing[0]!.accept({ video: true, fps: 24 })
	assert.deepEqual(engine.calls.at(-1), ['accept', 'a', true, 24])
	assert.equal(call.videoEnabled, true)
	assert.equal(manager.get('a'), call)
	await ringing[1]!.reject()
	assert.deepEqual(engine.calls.at(-1), ['reject', 'b'])
	assert.equal(manager.ringing.size, 0)
	await assert.rejects(ringing[0]!.accept(), /not ringing/)
})

test('an offline offer does not ring; its missed notice is emitted', async () => {
	const { manager, feed } = setup()
	const log: unknown[] = []
	manager.on('incoming', () => log.push('incoming'))
	manager.on('missed', (callId, reason, info) => log.push(['missed', callId, reason, info]))
	await feed({
		notices: [{ type: 'missed', from: '1234:1@lid', call_id: 'old', timestamp: 1700000000, reason: 'offline' }],
		call: offer('old', {}, { offline: true })
	})
	assert.deepEqual(log, [['missed', 'old', 'offline', { from: '1234:1@lid', timestamp: 1700000000 }]])
})

test('missed and ended-elsewhere notices settle a ringing call, once', async () => {
	const { manager, feed } = setup()
	const log: unknown[] = []
	manager.on('missed', (callId, reason) => log.push(['missed', callId, reason]))
	manager.on('endedElsewhere', (callId, outcome) => log.push(['elsewhere', callId, outcome]))
	await feed({ call: offer('x') })
	await feed({ call: offer('y') })
	const terminate = (callId: string, reason?: string): WireCall => ({
		from: '1234:1@lid',
		stanza_id: 's2',
		offline: false,
		action: { type: 'terminate', call_id: callId, call_creator: '1234@lid', reason }
	})
	await feed({
		notices: [{ type: 'missed', from: '1234:1@lid', call_id: 'x', timestamp: 1, reason: 'remote' }],
		call: terminate('x')
	})
	await feed({
		notices: [{ type: 'ended_elsewhere', from: '1234:1@lid', call_id: 'y', timestamp: 2, outcome: 'accepted' }],
		call: terminate('y', 'accepted_elsewhere')
	})
	assert.deepEqual(log, [
		['missed', 'x', 'remote'],
		['elsewhere', 'y', 'accepted']
	])
	assert.equal(manager.ringing.size, 0)
})

test('a group call notice is surfaced without ringing', async () => {
	const { manager, feed } = setup()
	const notices: unknown[] = []
	manager.on('groupCallNotice', notice => notices.push(notice))
	manager.on('incoming', () => assert.fail('a notice does not ring'))
	await feed({
		call: {
			from: '120363@g.us',
			stanza_id: 's',
			offline: false,
			action: { type: 'offer_notice', call_id: 'n', call_creator: '1234@lid', is_video: true, is_group: true }
		}
	})
	assert.deepEqual(notices, [{ callId: 'n', creator: '1234@lid', from: '120363@g.us', isVideo: true, isGroup: true }])
})

test('signals and late controls reach the tracked call, in order', async () => {
	const { manager, engine, feed } = setup()
	const call = await manager.placeGroupCall(['111@lid', '222@lid'])
	const wasm = engine.created[0]!
	const seen: string[] = []
	const signal = call.signal.bind(call)
	call.signal = action => {
		seen.push(action.type)
		signal(action)
	}
	const control = (type: string): WireCall => ({
		from: '111:1@lid',
		stanza_id: 's',
		offline: false,
		action: { type, call_id: wasm.id, call_creator: '888@lid' }
	})
	await feed({ call: control('accept'), controls: [control('user_action'), control('screen_share')] })
	assert.deepEqual(seen, ['accept', 'user_action', 'screen_share'])
})

test('placing: 1:1 with video, group by targets or by group jid, and call links', async () => {
	const { manager, engine } = setup()
	const direct = await manager.place('1234@lid', { video: true, fps: 30 })
	assert.equal(direct.kind, 'direct')
	assert.equal(direct.status, CallStatus.Offering)
	await manager.placeGroupCall(['111@lid'], { group: '120363@g.us' })
	await manager.placeGroupCall('120363@g.us', { video: true })
	const link = await manager.joinCallLink('https://call.whatsapp.com/video/tok', { video: true })
	assert.equal(link.isGroup, true)
	await manager.joinCallLink('tok')
	assert.deepEqual(engine.calls, [
		['call', '1234@lid', true, 30],
		['groupCall', ['111@lid'], '120363@g.us', false, undefined],
		['groupCallById', '120363@g.us', true, undefined],
		['callLink', 'https://call.whatsapp.com/video/tok', 'video', true, undefined],
		['callLink', 'tok', 'audio', false, undefined]
	])
	assert.equal(manager.active.size, 4, 'the last two share the fake id')
})

test('createCallLink and previewCallLink pass the media through', async () => {
	const { manager, engine } = setup()
	assert.deepEqual(await manager.createCallLink('video'), {
		token: 'tok',
		media: 'video',
		url: 'https://call.whatsapp.com/video/tok'
	})
	await manager.previewCallLink('https://call.whatsapp.com/video/tok')
	await manager.previewCallLink('tok')
	assert.deepEqual(engine.calls, [
		['createCallLink', 'video'],
		['previewCallLink', 'https://call.whatsapp.com/video/tok', 'video'],
		['previewCallLink', 'tok', 'audio']
	])
})

test('a closed socket ends calls locally and clears ringing offers', async () => {
	const { manager, engine, feed, ev } = setup()
	await feed({ call: offer('r') })
	const call = await manager.place('1234@lid')
	ev.emit('connection.update', { connection: 'close' })
	assert.equal(manager.ringing.size, 0)
	assert.deepEqual(engine.calls.at(-1), ['disconnect'])
	engine.created[0]!.finish()
	await flush()
	assert.deepEqual(call.state.endReason, { by: 'connection' })
})

test('call-link media comes from the URL, including /voice/ and regional hosts', async () => {
	const { manager, engine } = setup()
	await manager.joinCallLink('https://call.whatsapp.com/voice/tok', { media: 'video' })
	await manager.joinCallLink('https://call.whatsapp.com/VIDEO/tok')
	await manager.joinCallLink('https://web.whatsapp.com/call/voice/tok', { media: 'video' })
	await manager.joinCallLink('https://call.br.whatsapp.com/video/tok')
	await manager.joinCallLink('https://call.whatsapp.com/audio/tok', { media: 'video' })
	assert.deepEqual(
		engine.calls.map(c => c[2]),
		['audio', 'video', 'audio', 'video', 'audio']
	)
})

test('a throwing incoming listener is reported without changing the engine ack', async () => {
	const { manager, feed, errors } = setup()
	manager.on('incoming', () => {
		throw new Error('listener failed')
	})
	assert.deepEqual(await feed({ ack: 'engine', call: offer('c1') }), { ack: 'handled' })
	assert.equal(errors.length, 1)
})

test('timeout consumes only the current direct offer, without a reject fallback', async () => {
	const { manager, engine, feed } = setup()
	await feed({ call: offer('a') })
	const stale = manager.ringing.get('a')!
	await feed({ call: offer('a') })
	const current = manager.ringing.get('a')!
	await assert.rejects(stale.timeout(), /not ringing/)
	await feed({ call: offer('g', { is_group: true }) })
	await assert.rejects(manager.ringing.get('g')!.timeout(), /direct/)
	assert.ok(manager.ringing.has('g'))
	const start = engine.calls.length
	await Promise.all([current.timeout(), assert.rejects(current.timeout(), /not ringing/)])
	assert.equal(manager.ringing.has('a'), false)
	await assert.rejects(current.accept(), /not ringing/)
	await assert.rejects(current.reject(), /not ringing/)
	assert.deepEqual(engine.calls.slice(start), [['timeout', 'a']])
	await manager.destroy()
})

test('offline redelivery without a notice invalidates only the matching ringing offer', async () => {
	const { manager, engine, feed } = setup()
	await feed({ call: offer('a') })
	await feed({ call: offer('b') })
	const stale = manager.ringing.get('a')!
	const other = manager.ringing.get('b')!
	await feed({ call: offer('a', {}, { offline: true }) })
	const start = engine.calls.length
	await assert.rejects(stale.timeout(), /not ringing/)
	assert.deepEqual(engine.calls.slice(start), [])
	assert.equal(manager.ringing.has('a'), false)
	assert.equal(manager.ringing.get('b'), other)
	await manager.destroy()
})

test('a queued withdrawal wins over timeout, as does a disconnect', async () => {
	const { manager, engine, feed, ev } = setup()
	await feed({ call: offer('a') })
	const first = manager.ringing.get('a')!
	const withdrawal = feed({
		call: { ...offer('a'), action: { type: 'terminate', call_id: 'a', call_creator: '1234@lid' } }
	})
	await Promise.all([withdrawal, assert.rejects(first.timeout(), /not ringing/)])
	await feed({ call: offer('b') })
	const second = manager.ringing.get('b')!
	ev.emit('connection.update', { connection: 'close' })
	await assert.rejects(second.timeout(), /not ringing/)
	assert.equal(engine.calls.some(([name]) => name === 'timeout'), false)
	await manager.destroy()
})

test('a failed timeout send is not retried and does not restore the offer', async () => {
	const { manager, engine, feed } = setup()
	await feed({ call: offer('a') })
	const current = manager.ringing.get('a')!
	engine.timeout = async () => {
		throw new Error('send failed')
	}
	await assert.rejects(current.timeout(), /send failed/)
	await assert.rejects(current.timeout(), /not ringing/)
	await manager.destroy()
})

test('a second accept() while the first is in flight is refused, and so is reject()', async () => {
	const { manager, engine, feed } = setup()
	let release!: () => void
	const gate = new Promise<void>(resolve => (release = resolve))
	const accept = engine.accept.bind(engine)
	engine.accept = async (callId, video, fps) => {
		await gate
		return accept(callId, video, fps)
	}
	let incoming: IncomingCall | undefined
	manager.on('incoming', offered => (incoming = offered))
	await feed({ call: offer('c1') })
	const first = incoming!.accept()
	await flush()
	await assert.rejects(incoming!.accept(), /not ringing/)
	await assert.rejects(incoming!.reject(), /being accepted/)
	await assert.rejects(incoming!.timeout(), /not ringing/)
	release()
	assert.equal((await first).id, 'c1')
	assert.equal(engine.calls.filter(([name]) => name === 'accept').length, 1)
})

test('an ingest that completes after destroy() announces nothing', async () => {
	const { manager, engine, feed } = setup()
	let release!: () => void
	const gate = new Promise<void>(resolve => (release = resolve))
	const ingest = engine.ingest.bind(engine)
	engine.ingest = async () => {
		await gate
		return ingest()
	}
	const offers: IncomingCall[] = []
	manager.on('incoming', offered => offers.push(offered))
	const pending = feed({ ack: 'engine', call: offer('c1') })
	await flush()
	await manager.destroy()
	release()
	assert.deepEqual(await pending, { ack: 'handled' })
	assert.equal(offers.length, 0)
	assert.equal(manager.ringing.size, 0)
})

test('an offer flagged is_group is a group call even without a group jid or roster', async () => {
	const { manager, feed } = setup()
	let incoming: IncomingCall | undefined
	manager.on('incoming', offered => (incoming = offered))
	await feed({ call: offer('c1', { is_group: true }) })
	assert.equal(incoming!.isGroup, true)
})

test('answering a voice offer with video keeps it ringing; an engine failure ends it', async () => {
	const { manager, engine, feed } = setup()
	let incoming: IncomingCall | undefined
	manager.on('incoming', offered => (incoming = offered))
	await feed({ call: offer('v1') })
	await assert.rejects(incoming!.accept({ video: true }), /voice call/)
	assert.equal(manager.ringing.size, 1)
	assert.equal(engine.calls.filter(([name]) => name === 'accept').length, 0)
	engine.accept = async () => {
		throw new Error('call ended during answer setup')
	}
	await assert.rejects(incoming!.accept(), /answer setup/)
	assert.equal(manager.ringing.size, 0)
})
