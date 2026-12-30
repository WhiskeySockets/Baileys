import assert from 'node:assert/strict'
import { test } from 'node:test'
import { type Call, CallStatus } from '../src/call.js'
import { VideoPlayer } from '../src/video-player.js'
import type { GroupCallRoster } from '../src/wire.js'
import { createCall, type FakeWasmCall, flush } from './fake-wasm.js'

async function activate(call: Call, wasm: FakeWasmCall) {
	wasm.currentPhase = 'active'
	wasm.connected = true
	wasm.events.push({ type: 'mediaConnected' })
	await flush()
	assert.equal(call.status, CallStatus.Active)
}

/** A VideoPlayer stand-in: what a call does to it is all that matters here. */
function fakeVideoPlayer() {
	const player = new VideoPlayer()
	const sinks: { ready(): boolean; writeVideoFrame(frame: { data: Buffer; timestamp: number }): void }[] = []
	let keyframes = 0
	Object.assign(player, {
		subscribe: (sink: (typeof sinks)[number]) => void sinks.push(sink),
		unsubscribe: (sink: (typeof sinks)[number]) => void sinks.splice(sinks.indexOf(sink), 1),
		requestKeyframe: () => {
			keyframes++
			return true
		}
	})
	return { player, sinks, keyframes: () => keyframes }
}

const roster = (transactionId: number, connected: string[], others: string[] = []): GroupCallRoster => ({
	callId: 'call-1',
	callCreator: '1234@lid',
	transactionId,
	media: 'audio',
	connectedLimit: 32,
	joinable: true,
	avUpgradable: true,
	participants: [
		...connected.map(jid => ({ jid, state: 'connected', devices: [{ jid: jid.replace('@', ':1@') }] })),
		...others.map(jid => ({ jid, state: 'invited', devices: [] }))
	]
})

test('a subscribed VideoPlayer sends only while the call is Active and video is on', async () => {
	const { call, wasm } = createCall('outgoing')
	const { player, sinks } = fakeVideoPlayer()
	call.subscribe(player)
	assert.equal(sinks.length, 1)
	const [sink] = sinks
	assert.equal(sink!.ready(), false, 'not active yet')

	await activate(call, wasm)
	assert.equal(sink!.ready(), false, 'video is off')

	await call.startVideo({ fps: 20 })
	assert.deepEqual(wasm.controls.at(-1), ['startVideo', 20])
	assert.equal(call.videoEnabled, true)
	assert.equal(sink!.ready(), true)
	sink!.writeVideoFrame({ data: Buffer.from([0, 0, 0, 1, 0x65]), timestamp: 6000 })
	assert.deepEqual(
		wasm.pushedVideo.map(frame => frame.timestamp),
		[6000]
	)

	await call.stopVideo()
	assert.equal(sink!.ready(), false)
	assert.deepEqual(wasm.controls.at(-1), ['stopVideo'])
})

test('a call placed with video sends from the start and dropped units are counted', async () => {
	const { call, wasm } = createCall('outgoing', { video: true })
	const { player, sinks } = fakeVideoPlayer()
	call.subscribe(player)
	await activate(call, wasm)
	assert.equal(sinks[0]!.ready(), true)
	wasm.acceptVideoPush = false
	sinks[0]!.writeVideoFrame({ data: Buffer.alloc(4), timestamp: 0 })
	assert.equal(call.stats().videoFramesDropped, 1)
})

test('VideoKeyframeNeeded asks the subscribed player for an IDR, and starting video does too', async () => {
	const { call, wasm } = createCall('outgoing')
	const video = fakeVideoPlayer()
	call.subscribe(video.player)
	let needed = 0
	call.on('keyframeNeeded', () => needed++)
	wasm.events.push({ type: 'videoKeyframeNeeded' })
	await flush()
	assert.equal(video.keyframes(), 1)
	assert.equal(needed, 1)
	await call.startVideo()
	assert.equal(video.keyframes(), 2)
})

test('a peer upgrade request is surfaced and acceptVideo() answers it', async () => {
	const { call, wasm } = createCall('incoming')
	const requests: string[] = []
	const states: string[] = []
	call.on('videoUpgradeRequest', jid => requests.push(jid))
	call.on('peerVideo', state => states.push(state))
	wasm.events.push({
		type: 'peerVideoStateChanged',
		source: '1234:1@lid',
		callCreator: '1234@lid',
		state: 'upgradeRequest',
		upgradeRequest: true
	})
	await flush()
	assert.deepEqual(requests, ['1234:1@lid'])
	assert.deepEqual(states, ['upgradeRequest'])
	await call.acceptVideo()
	assert.deepEqual(wasm.controls.at(-1), ['acceptVideo', undefined])
	assert.equal(call.videoEnabled, true)
})

test('received 1:1 video reaches receiver.video() keyed by the peer, starting on a keyframe', async () => {
	const { call, wasm } = createCall('incoming')
	wasm.peer = '1234:1@lid'
	const chunks: Buffer[] = []
	call.receiver.video().on('data', chunk => chunks.push(chunk))
	const byUser: Buffer[] = []
	call.receiver.video('1234@lid').on('data', chunk => byUser.push(chunk))
	assert.ok(wasm.keyframeRequests >= 1, 'subscribing asks for a keyframe')

	wasm.video.push({ data: Uint8Array.of(1), keyframe: false, orientation: 0, timestamp: 0, generation: 1 })
	wasm.video.push({ data: Uint8Array.of(2), keyframe: true, orientation: 1, timestamp: 3000, generation: 1 })
	wasm.video.push({ data: Uint8Array.of(3), keyframe: false, orientation: 1, timestamp: 6000, generation: 1 })
	const frames: { orientation: number; sender: string }[] = []
	call.videoReceiver.on('frame', frame => frames.push(frame))
	await flush()
	await flush()
	assert.deepEqual(Buffer.concat(chunks), Buffer.from([2, 3]))
	assert.deepEqual(Buffer.concat(byUser), Buffer.from([2, 3]))
	assert.deepEqual(
		frames.map(frame => [frame.orientation, frame.sender]),
		[
			[0, '1234@lid'],
			[90, '1234@lid'],
			[90, '1234@lid']
		]
	)
})

test('group video frames are keyed by their sender', async () => {
	const { call, wasm } = createCall('incoming', { kind: 'group' })
	const alice: Buffer[] = []
	call.receiver.video('111@lid', { waitForKeyframe: false }).on('data', chunk => alice.push(chunk))
	wasm.video.push({
		data: Uint8Array.of(7),
		keyframe: true,
		orientation: 0,
		sender: '111@lid',
		device: '111:2@lid',
		timestamp: 0,
		generation: 1
	})
	wasm.video.push({
		data: Uint8Array.of(8),
		keyframe: true,
		orientation: 0,
		sender: '222@lid',
		device: '222:1@lid',
		timestamp: 0,
		generation: 1
	})
	await flush()
	await flush()
	assert.deepEqual(Buffer.concat(alice), Buffer.from([7]))
})

test('a group call is Active once the engine is, without 1:1 media readiness', () => {
	const { call, wasm } = createCall('outgoing', { kind: 'group' })
	assert.equal(call.isGroup, true)
	assert.equal(call.kind, 'group')
	wasm.currentPhase = 'active'
	call.refresh()
	assert.equal(call.status, CallStatus.Active)
})

test('a 1:1 call becomes a group call once the engine has group state', async () => {
	const { call, wasm } = createCall('outgoing')
	assert.equal(call.kind, 'direct')
	assert.deepEqual(call.participants, [])
	wasm.group = { snapshot: roster(1, ['1234@lid', '888@lid']), waitingRoom: null, raisedHands: [], screenShares: [] }
	assert.equal(call.kind, 'group')
	assert.deepEqual(
		call.participants.map(participant => participant.jid),
		['1234@lid', '888@lid']
	)
	await call.invite('555@lid')
	assert.deepEqual(wasm.controls.at(-1), ['inviteParticipant', '555@lid'])
})

test('roster updates emit join and leave per connected user', async () => {
	const { call, wasm } = createCall('outgoing', { kind: 'group' })
	const log: string[] = []
	call.on('participantJoin', participant => log.push(`+${participant.jid}`))
	call.on('participantLeave', participant => log.push(`-${participant.jid}`))
	call.on('rosterUpdate', update => log.push(`roster ${update.transactionId}`))
	wasm.events.push({ type: 'groupUpdated', update: roster(1, ['888@lid', '111@lid'], ['222@lid']) })
	wasm.events.push({ type: 'groupUpdated', update: roster(2, ['888@lid', '222@lid']) })
	await flush()
	assert.deepEqual(log, ['roster 1', '+888@lid', '+111@lid', 'roster 2', '+222@lid', '-111@lid'])
})

test('hands, reactions, screen shares and the waiting room are surfaced as events', async () => {
	const { call, wasm } = createCall('outgoing', { kind: 'group' })
	const log: unknown[] = []
	call.on('handRaised', (jid, raised) => log.push(['hand', jid, raised]))
	call.on('reaction', reaction => log.push(['reaction', reaction]))
	call.on('screenShare', (jid, state) => log.push(['screen', jid, state]))
	call.on('waitingRoom', room => log.push(['room', room.users.map((user: { jid: string }) => user.jid)]))
	wasm.events.push({ type: 'handRaised', participant: '111@lid', raised: true })
	wasm.events.push({
		type: 'reaction',
		participant: '111@lid',
		device: '111:1@lid',
		pid: 3,
		emoji: '👍',
		removed: false
	})
	wasm.events.push({ type: 'screenShareChanged', participant: '222@lid', state: 'started', screenShareId: 1 })
	wasm.events.push({
		type: 'waitingRoomUpdated',
		room: {
			callId: 'call-1',
			callCreator: '1234@lid',
			linkToken: 't',
			media: 'audio',
			enabled: true,
			isAdmin: true,
			users: [{ jid: '333@lid', state: 'waiting' }]
		}
	})
	await flush()
	assert.deepEqual(log, [
		['hand', '111@lid', true],
		['reaction', { participant: '111@lid', device: '111:1@lid', emoji: '👍', removed: false }],
		['screen', '222@lid', 'started'],
		['room', ['333@lid']]
	])
})

test('group and waiting-room controls go to the engine', async () => {
	const { call, wasm } = createCall('outgoing', { kind: 'group' })
	await call.raiseHand()
	await call.raiseHand(false)
	call.react('🎉')
	await call.ring('111@lid')
	await call.startScreenShare(4)
	await call.stopScreenShare()
	await call.setApprovalRequired(true)
	await call.admit('333@lid')
	await call.deny('444@lid')
	await call.setVideoOrientation(1)
	call.setVideoFec(false)
	call.requestKeyframe()
	assert.deepEqual(wasm.controls, [
		['setHandRaised', true],
		['setHandRaised', false],
		['sendReaction', '🎉'],
		['ringParticipant', '111@lid'],
		['startScreenShare', 4],
		['stopScreenShare'],
		['setApprovalRequired', true],
		['admitWaitingUser', '333@lid'],
		['denyWaitingUser', '444@lid'],
		['setVideoOrientation', 1],
		['setVideoFec', false],
		['requestPeerKeyframe', true]
	])
})

test('a call-link join waits in Waiting until admitted', () => {
	const { call, wasm } = createCall('outgoing', { kind: 'group' })
	wasm.currentPhase = 'waiting'
	call.refresh()
	assert.equal(call.status, CallStatus.Waiting)
	wasm.currentPhase = 'active'
	call.refresh()
	assert.equal(call.status, CallStatus.Active)
})

test('one participant leaving a group call does not end it as the peer', async () => {
	const { call, wasm } = createCall('outgoing', { kind: 'group' })
	call.signal({ type: 'terminate' })
	assert.notEqual(call.status, CallStatus.Ended)
	wasm.currentPhase = 'ended'
	call.signal({ type: 'terminate', reason: 'group_call_ended' })
	wasm.finish()
	await flush()
	assert.deepEqual(call.state.endReason, { by: 'peer', reason: 'group_call_ended' })
})

test('ending the call ends video streams and unsubscribes the video player', async () => {
	const { call, wasm } = createCall('outgoing', { video: true })
	const video = fakeVideoPlayer()
	call.subscribe(video.player)
	const stream = call.receiver.video('1234@lid')
	let ended = false
	stream.on('end', () => (ended = true)).resume()
	await call.hangup()
	wasm.finish()
	await flush()
	assert.equal(ended, true)
	assert.equal(video.sinks.length, 0)
	assert.equal(call.videoEnabled, false)
})
