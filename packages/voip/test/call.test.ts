import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Call, CallStatus, type CallState } from '../src/call.js'
import { AudioPlayer } from '../src/player.js'
import type { WasmCall } from '../src/wasm.js'
import { createCall, FakeWasmCall, flush, frameOf } from './fake-wasm.js'

function record(call: Call) {
	const changes: [CallStatus, CallStatus][] = []
	const perStatus: Record<string, number> = {}
	call.on('stateChange', (old: CallState, next: CallState) => changes.push([old.status, next.status]))
	for (const status of Object.values(CallStatus)) {
		call.on(status, () => (perStatus[status] = (perStatus[status] ?? 0) + 1))
	}

	return { changes, perStatus }
}

/** Drives the fake to an Active call. */
async function activate(call: Call, wasm: ReturnType<typeof createCall>['wasm']) {
	wasm.currentPhase = 'active'
	wasm.connected = true
	wasm.events.push({ type: 'mediaConnected' })
	await flush()
	assert.equal(call.status, CallStatus.Active)
}

test('an outgoing call starts in Offering and an incoming one in Connecting', () => {
	assert.equal(createCall('outgoing').call.status, CallStatus.Offering)
	assert.equal(createCall('incoming').call.status, CallStatus.Connecting)
})

test('id, peer and direction come from the engine call', () => {
	const { call } = createCall('outgoing')
	assert.equal(call.id, 'call-1')
	assert.equal(call.peer, '1234@lid')
	assert.equal(call.direction, 'outgoing')
})

test('outgoing phases map to Offering, Ringing, Connecting, Active', async () => {
	const { call, wasm } = createCall('outgoing')
	const { changes, perStatus } = record(call)

	call.refresh()
	assert.equal(call.status, CallStatus.Offering)
	assert.deepEqual(changes, [], 'calling -> Offering is not a change')

	wasm.currentPhase = 'ringing'
	call.refresh()
	call.refresh()
	assert.equal(call.status, CallStatus.Ringing)

	wasm.currentPhase = 'active'
	call.refresh()
	assert.equal(call.status, CallStatus.Connecting, 'active without media is still Connecting')

	wasm.connected = true
	wasm.events.push({ type: 'mediaConnected' })
	await flush()
	assert.equal(call.status, CallStatus.Active)
	call.refresh()

	assert.deepEqual(changes, [
		[CallStatus.Offering, CallStatus.Ringing],
		[CallStatus.Ringing, CallStatus.Connecting],
		[CallStatus.Connecting, CallStatus.Active]
	])
	assert.deepEqual(perStatus, { ringing: 1, connecting: 1, active: 1 })
})

test('incoming calling/ringing phases map to Connecting', () => {
	const { call, wasm } = createCall('incoming')
	const { changes } = record(call)
	wasm.currentPhase = 'calling'
	call.refresh()
	wasm.currentPhase = 'ringing'
	call.refresh()
	wasm.currentPhase = 'connecting'
	call.refresh()
	assert.equal(call.status, CallStatus.Connecting)
	assert.deepEqual(changes, [])
})

test('ended phase ends the call by the peer, with the reason from the signal', async () => {
	const { call, wasm } = createCall('outgoing')
	const { changes, perStatus } = record(call)
	wasm.currentPhase = 'ringing'
	call.refresh()

	// A busy reject is one device; the call keeps ringing on the others.
	call.signal({ type: 'reject', reason: 'busy' })
	assert.equal(call.status, CallStatus.Ringing)

	wasm.currentPhase = 'ended'
	call.signal({ type: 'reject' })
	assert.equal(call.status, CallStatus.Ended)
	assert.deepEqual(call.state.endReason, { by: 'peer', reason: 'declined' })

	// The engine winding down afterwards must not emit again.
	wasm.finish()
	await flush()
	call.refresh()
	assert.deepEqual(perStatus, { ringing: 1, ended: 1 })
	assert.deepEqual(changes.at(-1), [CallStatus.Ringing, CallStatus.Ended])
})

test('a terminate without reason uses the action type', () => {
	const { call, wasm } = createCall('incoming')
	wasm.currentPhase = 'ended'
	call.signal({ type: 'terminate' })
	assert.deepEqual(call.state.endReason, { by: 'peer', reason: 'terminate' })
})

test('the engine ending by itself ends the call by the peer', async () => {
	const { call, wasm } = createCall('incoming')
	const { perStatus } = record(call)
	wasm.finish()
	await flush()
	assert.equal(call.status, CallStatus.Ended)
	assert.deepEqual(call.state.endReason, { by: 'peer' })
	assert.equal(perStatus.ended, 1)
})

test('a non-terminating signal just refreshes', () => {
	const { call, wasm } = createCall('outgoing')
	wasm.currentPhase = 'ringing'
	call.signal({ type: 'receipt' })
	assert.equal(call.status, CallStatus.Ringing)
})

test('hangup() ends locally, terminates once and is idempotent', async () => {
	const { call, wasm } = createCall('outgoing')
	const { perStatus } = record(call)
	await activate(call, wasm)

	await call.hangup()
	assert.equal(call.status, CallStatus.Ended)
	assert.deepEqual(call.state.endReason, { by: 'local' })
	assert.equal(wasm.terminateCalls, 1)

	await call.hangup()
	await call.destroy()
	assert.equal(wasm.terminateCalls, 1)

	// The engine then reports ended and closes with reason local: nothing changes.
	wasm.events.push({ type: 'closed', reason: 'local' })
	wasm.finish()
	await flush()
	assert.deepEqual(call.state.endReason, { by: 'local' })
	assert.equal(perStatus.ended, 1)
})

test('two concurrent hangup() calls terminate the engine call once', async () => {
	const { call, wasm } = createCall('outgoing')
	await Promise.all([call.hangup(), call.hangup()])
	assert.equal(call.status, CallStatus.Ended)
	assert.equal(wasm.terminateCalls, 1)
})

test('engine ending after a local hangup started is attributed to local', async () => {
	const { call, wasm } = createCall('outgoing')
	let release!: () => void
	wasm.terminate = () => {
		wasm.terminateCalls++
		return new Promise(resolve => (release = () => resolve('notified')))
	}

	const hangup = call.hangup()
	wasm.finish()
	await flush()
	assert.equal(call.status, CallStatus.Ended)
	assert.deepEqual(call.state.endReason, { by: 'local' })
	release()
	await hangup
	assert.deepEqual(call.state.endReason, { by: 'local' })
})

test('a media closed event ends the call by media', async () => {
	const { call, wasm } = createCall('outgoing')
	const { perStatus } = record(call)
	await activate(call, wasm)
	const ends: CallState[] = []
	call.on('ended', (_old: CallState, next: CallState) => ends.push(next))

	wasm.events.push({ type: 'closed', reason: 'dtls', detail: 'handshake timeout' })
	await flush()
	assert.equal(call.status, CallStatus.Ended)
	assert.deepEqual(call.state.endReason, { by: 'media', reason: 'dtls', detail: 'handshake timeout' })
	assert.equal(ends.length, 1)

	wasm.finish()
	await flush()
	assert.equal(perStatus.ended, 1)
	assert.equal(call.state.endReason?.by, 'media')
})

test('a closed event without reason uses unknown', async () => {
	const { call, wasm } = createCall('incoming')
	wasm.events.push({ type: 'closed' })
	await flush()
	assert.deepEqual(call.state.endReason, { by: 'media', reason: 'unknown', detail: undefined })
})

test('media failure events emit error, debug sees every event', async () => {
	const { call, wasm } = createCall('outgoing')
	const errors: Error[] = []
	const debug: unknown[] = []
	call.on('error', error => errors.push(error))
	call.on('debug', event => debug.push(event))
	wasm.events.push({ type: 'relayAllocateFailed', code: 403 })
	wasm.events.push({ type: 'mediaSetupFailed' })
	wasm.events.push({ type: 'somethingElse' })
	await flush()
	assert.deepEqual(
		errors.map(error => error.message),
		['call media failed: relayAllocateFailed (403)', 'call media failed: mediaSetupFailed']
	)
	assert.equal(debug.length, 3)
	assert.notEqual(call.status, CallStatus.Ended)
})

test('incoming audio reaches the receiver', async () => {
	const { call, wasm } = createCall('incoming')
	const stream = call.receiver.subscribe()
	const chunks: Buffer[] = []
	stream.on('data', chunk => chunks.push(chunk))
	wasm.audio.push(frameOf(5))
	wasm.audio.push(frameOf(6))
	await flush()
	assert.equal(chunks.length, 2)
	assert.equal(chunks[1]!.readInt16LE(0), 6)
})

test('ending the call ends receiver streams', async () => {
	const { call, wasm } = createCall('incoming')
	const stream = call.receiver.subscribe()
	let ended = false
	stream.on('end', () => (ended = true))
	stream.resume()
	wasm.finish()
	await flush()
	await flush()
	assert.equal(ended, true)
})

test('mute state is read from and written to the engine', async () => {
	const { call, wasm } = createCall('outgoing')
	assert.equal(call.muted, false)
	await call.setMuted(true)
	assert.equal(wasm.muted, true)
	assert.equal(call.muted, true)
})

/** A player whose frames are pushed by hand, without timers. */
function manualPlayer() {
	const player = new AudioPlayer()
	const sinks: { ready(): boolean; writeFrame(frame: Int16Array): void }[] = []
	const subscribe = player.subscribe.bind(player)
	const unsubscribe = player.unsubscribe.bind(player)
	player.subscribe = sink => {
		sinks.push(sink)
		subscribe(sink)
	}
	player.unsubscribe = sink => {
		sinks.splice(sinks.indexOf(sink), 1)
		unsubscribe(sink)
	}
	return { player, write: (frame: Int16Array) => sinks.forEach(sink => sink.ready() && sink.writeFrame(frame)) }
}

test('frames from the player are pushed only while Active', async () => {
	const { call, wasm } = createCall('outgoing')
	const { player, write } = manualPlayer()
	call.subscribe(player)
	assert.equal(player.playable, 0, 'a call that is not Active is not playable yet')

	write(frameOf(1))
	wasm.currentPhase = 'ringing'
	call.refresh()
	write(frameOf(2))
	assert.equal(wasm.pushed.length, 0)

	await activate(call, wasm)
	write(frameOf(3))
	write(frameOf(4))
	assert.deepEqual(
		wasm.pushed.map(frame => frame[0]),
		[3, 4]
	)

	await call.hangup()
	assert.equal(player.playable, 0, 'ending unsubscribes the player')
	write(frameOf(5))
	assert.equal(wasm.pushed.length, 2)
})

test('dropped frames are counted in stats()', async () => {
	const { call, wasm } = createCall('outgoing')
	const { player, write } = manualPlayer()
	call.subscribe(player)
	await activate(call, wasm)
	write(frameOf(1))
	wasm.acceptPush = false
	write(frameOf(2))
	write(frameOf(3))
	const stats = call.stats()
	assert.equal(stats.codec, 'mlow')
	assert.equal(stats.framesDropped, 2)
	assert.equal(stats.rtpReceived, 10)
})

test('subscribe(player) replaces the previous player', async () => {
	const { call, wasm } = createCall('outgoing')
	const first = manualPlayer()
	const second = manualPlayer()
	const firstSub = call.subscribe(first.player)
	const secondSub = call.subscribe(second.player)
	assert.equal(firstSub.player, first.player)
	await activate(call, wasm)
	assert.equal(first.player.playable, 0)
	assert.equal(second.player.playable, 1)
	first.write(frameOf(1))
	second.write(frameOf(2))
	assert.deepEqual(
		wasm.pushed.map(frame => frame[0]),
		[2]
	)

	// A stale unsubscribe must not detach the current player.
	firstSub.unsubscribe()
	assert.equal(second.player.playable, 1)
	secondSub.unsubscribe()
	assert.equal(second.player.playable, 0)
	second.write(frameOf(3))
	assert.equal(wasm.pushed.length, 1)
})

test('a stop during a pending video start wins in the engine too; a failed second start does not cancel the first', async () => {
	const { wasm, call } = createCall('incoming')
	let release!: () => void
	wasm.acceptVideo = () => {
		wasm.controls.push(['acceptVideo'])
		return new Promise<void>(resolve => (release = resolve))
	}
	const first = call.acceptVideo()
	const stopping = call.stopVideo()
	await Promise.resolve()
	assert.deepEqual(wasm.controls, [['acceptVideo']], 'the stop waits for the pending start')
	release()
	await Promise.all([first, stopping])
	assert.equal(call.videoEnabled, false, 'started before the stop, finished after it')
	assert.deepEqual(wasm.controls, [['acceptVideo'], ['stopVideo']], 'the engine handles the stop last')

	wasm.acceptVideo = () => new Promise<void>(resolve => (release = resolve))
	const again = call.acceptVideo()
	await Promise.resolve()
	const releaseFirst = release
	wasm.acceptVideo = async () => {
		throw new Error('no upgrade to accept')
	}
	const failing = assert.rejects(call.acceptVideo(), /no upgrade/)
	releaseFirst()
	await again
	await failing
	assert.equal(call.videoEnabled, true)
})

test('pushed audio follows a changed peer before the next phase refresh', async () => {
	let push!: (frame: Int16Array) => void
	let unsubscribed = 0
	const wasm = Object.assign(new FakeWasmCall(), {
		onPcm(callback: typeof push) {
			push = callback
			return () => unsubscribed++
		}
	})
	const call = new Call(wasm as unknown as WasmCall, 'outgoing')
	const feed = call.receiver.subscribe()
	const previous = call.receiver.subscribe(wasm.peer)
	wasm.peer = '5678@lid'
	const current = call.receiver.subscribe(wasm.peer)
	push(frameOf(3000))
	assert.equal(previous.readableLength, 0)
	assert.equal(current.readableLength, 1920)
	assert.ok(call.receiver.speaking.users.has(wasm.peer))

	// A stalled feed must not hold up a subscriber reading each 20 ms frame.
	current.read()
	for (let i = 0; i < 510; i++) {
		push(frameOf(i, 320))
		assert.equal(current.read()?.readInt16LE(0), i)
	}
	assert.equal(feed.readableLength, 320_000)
	// Newer Node versions return one frame for each read, older ones all of them.
	while (feed.read() !== null) continue
	push(frameOf(999, 320))
	assert.equal(feed.read()?.readInt16LE(0), 999)
	await call.hangup()
	assert.equal(unsubscribed, 1)
})
