import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import type { BinaryNode, WASocket } from 'baileys'
import { CallStatus } from '../src/call.js'
import { CallManager, type IncomingCall, type VoiceChat } from '../src/manager.js'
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

	async voiceChat(group: string, targets?: string[]) {
		this.calls.push(['voiceChat', group, targets])
		return this.created_('vc-out-1')
	}

	async joinVoiceChat(callId: string, creator: string, group?: string) {
		this.calls.push(['joinVoiceChat', callId, creator, group])
		return this.created_(callId)
	}

	async queryLobby(callId: string, creator: string) {
		this.calls.push(['queryLobby', callId, creator])
		return {
			callId,
			callCreator: creator,
			transactionId: 1,
			media: 'audio',
			connectedLimit: 32,
			joinable: true,
			avUpgradable: false,
			participants: []
		}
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

	forget(_callId: string) {}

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

const chatGroup = '120363@g.us'

const voiceChatWire = (callId: string, joinable: boolean): WireCall =>
	offer(callId, { group_jid: chatGroup, is_lightweight: true, joinable, announcement: !joinable })

test('offline voice chat offers neither ring nor replace a live invitation', async () => {
	const { manager, feed } = setup()
	const events: string[] = []
	manager.on('incoming', () => events.push('incoming'))
	manager.on('voiceChat', () => events.push('voiceChat'))
	await feed({ call: { ...voiceChatWire('vc', true), offline: true } })
	await feed({ call: { ...voiceChatWire('vc', false), offline: true } })
	assert.deepEqual(events, [])
	assert.equal(manager.ringing.size, 0)
	await feed({ call: voiceChatWire('vc', true) })
	const live = manager.ringing.get('vc')
	await feed({ call: { ...voiceChatWire('vc', true), offline: true } })
	assert.equal(manager.ringing.get('vc'), live)
	assert.deepEqual(events, ['incoming'])
})

test('a voice chat wave is announced as voiceChat, does not ring, and is not reported missed when it ends', async () => {
	const { manager, feed } = setup()
	const log: unknown[] = []
	manager.on('incoming', () => log.push('incoming'))
	manager.on('missed', () => log.push('missed'))
	manager.on('endedElsewhere', () => log.push('endedElsewhere'))
	manager.on('voiceChat', (chat: VoiceChat) => log.push(['voiceChat', chat.callId, chat.groupJid, chat.creator]))
	await feed({ call: voiceChatWire('vc-1', false) })
	await feed({ call: voiceChatWire('vc-1', false) })
	assert.equal(manager.ringing.size, 0)
	await feed({
		notices: [{ type: 'missed', from: '1234:1@lid', call_id: 'vc-1', timestamp: 1, reason: 'remote' }]
	})
	assert.deepEqual(log, [['voiceChat', 'vc-1', chatGroup, '1234@lid']])
})

test('the invite of a voice chat rings as an IncomingCall with isVoiceChat', async () => {
	const { manager, feed } = setup()
	const ringing: IncomingCall[] = []
	manager.on('incoming', call => ringing.push(call))
	await feed({ call: voiceChatWire('vc-1', false) })
	await feed({ call: voiceChatWire('vc-1', true) })
	await feed({ call: offer('plain', { group_jid: chatGroup }) })
	assert.deepEqual(
		ringing.map(call => [call.id, call.isVoiceChat]),
		[
			['vc-1', true],
			['plain', false]
		]
	)
})

test('acceptVoiceChatRing waits for the ring, joins, and leaveVoiceChat hangs up', async () => {
	const { manager, engine, feed } = setup()
	const joining = manager.acceptVoiceChatRing(chatGroup, { timeoutMs: 1000 })
	await feed({ call: voiceChatWire('vc-1', true) })
	const call = await joining
	assert.deepEqual(engine.calls.at(-1), ['accept', 'vc-1', false, undefined])
	assert.equal(manager.getVoiceChat(chatGroup), call)
	await assert.rejects(manager.acceptVoiceChatRing(chatGroup), /Already in the voice chat/)
	assert.equal(await manager.leaveVoiceChat(chatGroup), true)
	assert.equal(engine.created[0]!.terminateCalls, 1)
	assert.equal(manager.getVoiceChat(chatGroup), undefined)
	assert.equal(await manager.leaveVoiceChat(chatGroup), false)
})

test('acceptVoiceChatRing takes a ring that already came, and ignores rings of other groups', async () => {
	const { manager, engine, feed } = setup()
	await feed({ call: offer('other', { group_jid: '999@g.us', is_lightweight: true, joinable: true }) })
	await feed({ call: voiceChatWire('vc-1', true) })
	const call = await manager.acceptVoiceChatRing(chatGroup)
	assert.equal(call.id, 'vc-1')
	assert.deepEqual(engine.calls.at(-1), ['accept', 'vc-1', false, undefined])
	assert.equal(manager.ringing.has('other'), true)
})

test('acceptVoiceChatRing times out, and an abort signal stops the wait', async () => {
	const { manager } = setup()
	await assert.rejects(manager.acceptVoiceChatRing(chatGroup, { timeoutMs: 10 }), /Nobody rang/)
	assert.equal(manager.listenerCount('incoming'), 0)

	const controller = new AbortController()
	const waiting = manager.acceptVoiceChatRing(chatGroup, { signal: controller.signal })
	controller.abort(new Error('changed my mind'))
	await assert.rejects(waiting, /changed my mind/)
	assert.equal(manager.listenerCount('incoming'), 0)

	const aborted = AbortSignal.abort(new Error('already aborted'))
	await assert.rejects(manager.acceptVoiceChatRing(chatGroup, { signal: aborted }), /already aborted/)
})

test('destroy() and a closed socket cancel a pending acceptVoiceChatRing', async () => {
	const first = setup()
	const closing = first.manager.acceptVoiceChatRing(chatGroup)
	first.ev.emit('connection.update', { connection: 'close' })
	await assert.rejects(closing, /Connection closed/)

	const second = setup()
	const destroying = second.manager.acceptVoiceChatRing(chatGroup)
	await second.manager.destroy()
	await assert.rejects(destroying, /destroyed/)
	await assert.rejects(second.manager.acceptVoiceChatRing(chatGroup), /destroyed/)
})

test('startVoiceChat uses native voiceChat for whole group or explicit targets and rejects video', async () => {
	const { manager, engine } = setup()
	const chat = await manager.startVoiceChat(chatGroup)
	assert.deepEqual(engine.calls.at(-1), ['voiceChat', chatGroup, undefined])
	assert.equal(manager.getVoiceChat(chatGroup), chat)
	await chat.wave('333@lid')
	await chat.waveAll()
	assert.deepEqual(engine.created[0]?.controls, [['waveParticipant', '333@lid'], ['waveAll']])
	await chat.hangup()

	const targeted = await manager.startVoiceChat(chatGroup, ['1234@lid'])
	assert.deepEqual(engine.calls.at(-1), ['voiceChat', chatGroup, ['1234@lid']])
	await targeted.hangup()

	await assert.rejects(manager.placeGroupCall(chatGroup, { lightweight: true, video: true }), /audio-only/)
	await assert.rejects(manager.placeGroupCall(['1234@lid'], { lightweight: true }), /bound group JID/)
})

test('startVoiceChat refuses a second chat in the same group', async () => {
	const { manager } = setup()
	const chat = await manager.startVoiceChat(chatGroup, ['1234@lid'])
	await assert.rejects(manager.startVoiceChat(chatGroup, ['1234@lid']), /already running/)
	await chat.hangup()
	assert.equal(manager.getVoiceChat(chatGroup), undefined)
	await manager.startVoiceChat(chatGroup, ['1234@lid'])
})

test('startVoiceChat with timeoutMs resolves once someone joins', async () => {
	const { manager, engine } = setup()
	const starting = manager.startVoiceChat(chatGroup, ['1234@lid'], { timeoutMs: 1000 })
	await flush()
	const wasm = engine.created[0]!
	wasm.currentPhase = 'active'
	manager.get('vc-out-1')!.refresh()
	const call = await starting
	assert.equal(call.status, CallStatus.Active)
	assert.equal(wasm.terminateCalls, 0)
})

test('startVoiceChat with timeoutMs hangs up and rejects when nobody joins', async () => {
	const { manager, engine } = setup()
	await assert.rejects(manager.startVoiceChat(chatGroup, ['1234@lid'], { timeoutMs: 10 }), /Nobody joined/)
	assert.equal(engine.created[0]!.terminateCalls, 1)
	assert.equal(manager.getVoiceChat(chatGroup), undefined)
})

test('startVoiceChat reports the time limit while its hangup is stalled, and keeps the chat until it is through', async () => {
	const { manager, engine } = setup()
	let release!: () => void
	const stalled = new Promise<void>(resolve => (release = resolve))
	const starting = manager.startVoiceChat(chatGroup, ['1234@lid'], { timeoutMs: 10 })
	await flush()
	engine.created[0]!.terminate = async () => {
		await stalled
		return 'notified'
	}

	await assert.rejects(starting, { name: 'TimeoutError' })
	await assert.rejects(manager.startVoiceChat(chatGroup, ['1234@lid']), /already running/)
	release()
	await flush()
	assert.equal(manager.getVoiceChat(chatGroup), undefined)
	await manager.startVoiceChat(chatGroup, ['1234@lid'])
})

test('startVoiceChat with a signal hangs up and rejects with its reason when aborted', async () => {
	const { manager, engine } = setup()
	const controller = new AbortController()
	const starting = manager.startVoiceChat(chatGroup, ['1234@lid'], { signal: controller.signal })
	await flush()
	controller.abort(new Error('cancelled'))
	await assert.rejects(starting, /cancelled/)
	assert.equal(engine.created[0]!.terminateCalls, 1)
})

test('aborting during setup releases the group before a late active handle arrives', async () => {
	const { manager, engine } = setup()
	const controller = new AbortController()
	const start = engine.voiceChat.bind(engine)
	let finish!: (call: FakeWasmCall) => void
	engine.voiceChat = () => new Promise(resolve => (finish = resolve))
	const starting = manager.startVoiceChat(chatGroup, { signal: controller.signal })
	await flush()
	assert.ok(finish)
	controller.abort(new Error('cancelled during setup'))
	await assert.rejects(starting, /cancelled during setup/)
	assert.equal(manager.active.size, 0)
	assert.equal(manager.getVoiceChat(chatGroup), undefined)

	engine.voiceChat = start
	const retry = await manager.startVoiceChat(chatGroup)
	const late = new FakeWasmCall()
	late.currentPhase = 'active'
	finish(late)
	await flush()
	assert.equal(late.terminateCalls, 1)
	assert.equal(manager.getVoiceChat(chatGroup), retry)
	assert.deepEqual([...manager.active.values()], [retry])
	await retry.hangup()
})

test('the start deadline includes offer setup and a late handle cannot replace the retry', async () => {
	const { manager, engine } = setup()
	const start = engine.voiceChat.bind(engine)
	let finish!: (call: FakeWasmCall) => void
	engine.voiceChat = () => new Promise(resolve => (finish = resolve))
	await assert.rejects(manager.startVoiceChat(chatGroup, { timeoutMs: 10 }), { name: 'TimeoutError' })
	assert.equal(manager.getVoiceChat(chatGroup), undefined)
	engine.voiceChat = start
	const retry = await manager.startVoiceChat(chatGroup)
	const late = new FakeWasmCall()
	finish(late)
	await flush()
	assert.equal(late.terminateCalls, 1)
	assert.deepEqual([...manager.active.values()], [retry])
	await retry.hangup()
})

test('aborting before the engine loads never sends an offer', async () => {
	const { manager, engine } = setup()
	const controller = new AbortController()
	const starting = manager.startVoiceChat(chatGroup, { signal: controller.signal })
	controller.abort(new Error('cancelled before setup'))
	await assert.rejects(starting, /cancelled before setup/)
	await flush()
	assert.deepEqual(engine.calls, [])
	await (await manager.startVoiceChat(chatGroup)).hangup()
})

test('a failed startVoiceChat does not leave the group blocked', async () => {
	const { manager, engine } = setup()
	engine.voiceChat = async () => {
		throw new Error('group offer rejected with error 412')
	}
	await assert.rejects(manager.startVoiceChat(chatGroup, ['1234@lid']), /412/)
	assert.equal(manager.getVoiceChat(chatGroup), undefined)
	await assert.rejects(manager.startVoiceChat(chatGroup, ['1234@lid']), /412/)
})

test('joinVoiceChat joins directly via lobby and queryLobby fetches the snapshot', async () => {
	const { manager, engine } = setup()
	const roster = await manager.queryLobby('vc-lobby', '1234@lid')
	assert.deepEqual(engine.calls.at(-1), ['queryLobby', 'vc-lobby', '1234@lid'])
	assert.equal(roster?.callId, 'vc-lobby')

	const call = await manager.joinVoiceChat({
		callId: 'vc-lobby',
		creator: '1234@lid',
		from: '1234:1@lid',
		groupJid: chatGroup,
		participants: []
	})
	assert.deepEqual(engine.calls.at(-1), ['joinVoiceChat', 'vc-lobby', '1234@lid', chatGroup])
	assert.equal(manager.getVoiceChat(chatGroup), call)
	await call.hangup()
	assert.equal(manager.getVoiceChat(chatGroup), undefined)
})

test('a late wave leaves an existing invite answerable and a manual accept tracks the chat', async () => {
	const { manager, feed, engine } = setup()
	const waves: VoiceChat[] = []
	manager.on('voiceChat', chat => waves.push(chat))
	await feed({ call: voiceChatWire('vc-race', true) })
	const ring = manager.ringing.get('vc-race')
	assert.ok(ring?.isJoinable)
	await feed({ call: voiceChatWire('vc-race', false) })
	assert.equal(manager.ringing.get('vc-race'), ring)
	assert.deepEqual(waves, [])
	const call = await ring.accept()
	assert.equal(manager.getVoiceChat(chatGroup), call)
	assert.deepEqual(engine.calls, [['accept', 'vc-race', false, undefined]])
	await call.hangup()
})

test('simultaneous starts reserve the group before the engine loads', async () => {
	const { manager, engine } = setup()
	const first = manager.startVoiceChat(chatGroup)
	await assert.rejects(manager.startVoiceChat(chatGroup), /already running/)
	assert.equal(engine.created.length, 1)
	await (await first).hangup()
})

test('an aborted start sends nothing and an aborted wait leaves a pending ring alone', async () => {
	const { manager, feed, engine } = setup()
	const signal = AbortSignal.abort(new Error('cancelled'))
	await assert.rejects(manager.startVoiceChat(chatGroup, undefined, { signal }), /cancelled/)
	await feed({ call: voiceChatWire('vc-abort', true) })
	await assert.rejects(manager.acceptVoiceChatRing(chatGroup, { signal }), /cancelled/)
	assert.equal(manager.ringing.size, 1)
	assert.deepEqual(engine.calls, [])
})

test('a failed lobby join releases both the call and the group for retry', async () => {
	const { manager, engine } = setup()
	const join = engine.joinVoiceChat.bind(engine)
	engine.joinVoiceChat = async () => {
		throw new Error('join failed')
	}
	const chat = { callId: 'vc-retry', creator: '1234@lid', groupJid: chatGroup, from: '1234@lid', participants: [] }
	await assert.rejects(manager.joinVoiceChat(chat), /join failed/)
	engine.joinVoiceChat = join
	const first = manager.joinVoiceChat(chat)
	await assert.rejects(manager.joinVoiceChat(chat), /Already/)
	await (await first).hangup()
})

test('joinVoiceChat uses a matching retained invitation and refuses a conflicting creator', async () => {
	const { manager, feed, engine } = setup()
	await feed({ call: voiceChatWire('vc-ring', true) })
	await assert.rejects(manager.joinVoiceChat('vc-ring', '999@lid'), /Conflicting/)
	const ring = manager.ringing.get('vc-ring')
	assert.ok(ring)
	await assert.rejects(ring.accept({ video: true }), /audio-only/)
	const call = await manager.joinVoiceChat('vc-ring', '1234:2@lid')
	assert.deepEqual(engine.calls, [['accept', 'vc-ring', false, undefined]])
	assert.equal(manager.getVoiceChat(chatGroup), call)
	await call.hangup()
})

test('an ordinary call in the same group stays ordinary while a lightweight call starts', async () => {
	const { manager, engine } = setup()
	const [chat, call] = await Promise.all([
		manager.placeGroupCall(['1234@lid'], { group: chatGroup, lightweight: true }),
		manager.placeGroupCall(chatGroup, { video: true, fps: 20 })
	])
	assert.deepEqual(engine.calls, [
		['voiceChat', chatGroup, ['1234@lid']],
		['groupCallById', chatGroup, true, 20]
	])
	assert.equal(manager.getVoiceChat(chatGroup), chat)
	await call.hangup()
	assert.equal(manager.getVoiceChat(chatGroup), chat)
	await chat.hangup()
})

test('a ring received during a refused lobby join stays answerable', async () => {
	const { manager, engine, feed } = setup()
	engine.joinVoiceChat = async callId => {
		await feed({ call: voiceChatWire(callId, true) })
		throw new Error('invitation arrived')
	}
	await assert.rejects(manager.joinVoiceChat('vc', '1234@lid'), /invitation arrived/)
	const call = await manager.acceptVoiceChatRing(chatGroup)
	assert.equal(call.id, 'vc')
	assert.equal(manager.ringing.size, 0)
	await call.hangup()
})

test('a ring survives when the joined handle reveals an occupied group', async () => {
	const { manager, engine, feed } = setup()
	const existing = await manager.startVoiceChat(chatGroup)
	const join = engine.joinVoiceChat.bind(engine)
	const forgotten: string[] = []
	engine.forget = id => forgotten.push(id)
	engine.joinVoiceChat = async (id, creator) => {
		await feed({ call: voiceChatWire(id, true) })
		const handle = await join(id, creator)
		handle.group = { snapshot: { groupJid: chatGroup } }
		return handle
	}
	await assert.rejects(manager.joinVoiceChat('vc-conflict', '1234@lid'), /Already in this voice chat/)
	assert.equal(manager.getVoiceChat(chatGroup), existing)
	assert.equal(engine.created.at(-1)?.terminateCalls, 1)
	assert.deepEqual(forgotten, [])
	await existing.hangup()
	const joined = await manager.acceptVoiceChatRing(chatGroup, { timeoutMs: 100 })
	assert.equal(joined.id, 'vc-conflict')
	await joined.hangup()
})
