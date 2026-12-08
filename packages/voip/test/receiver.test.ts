import assert from 'node:assert/strict'
import type { Readable } from 'node:stream'
import { afterEach, beforeEach, test } from 'node:test'
import { FRAME_MS, FRAME_SAMPLES } from '../src/audio.js'
import { CallReceiver } from '../src/receiver.js'
import { flush, frameOf, useManualNow } from './fake-wasm.js'

const peer = '1234@lid'
const LOUD = 3000
const QUIET = 0

let now: ReturnType<typeof useManualNow>

beforeEach(() => {
	now = useManualNow()
})

afterEach(() => {
	now.reset()
})

function collect(stream: Readable) {
	const chunks: Buffer[] = []
	let ended = false
	stream.on('data', chunk => chunks.push(chunk))
	stream.on('end', () => (ended = true))
	return {
		chunks,
		get ended() {
			return ended
		}
	}
}

/** Feeds one frame per 60 ms. */
function feed(receiver: CallReceiver, values: number[]) {
	for (const value of values) {
		receiver.frame(frameOf(value))
		now.advance(FRAME_MS)
	}
}

test('subscribe() streams frames from the peer as s16le', async () => {
	const receiver = new CallReceiver(() => peer)
	const out = collect(receiver.subscribe())
	const frame = new Int16Array(FRAME_SAMPLES)
	frame[0] = -2
	frame[1] = 0x1234
	frame[FRAME_SAMPLES - 1] = 32767
	receiver.frame(frame)
	await flush()

	assert.equal(out.chunks.length, 1)
	const bytes = out.chunks[0]!
	assert.equal(bytes.length, FRAME_SAMPLES * 2)
	assert.equal(bytes.readInt16LE(0), -2)
	assert.deepEqual([...bytes.subarray(2, 4)], [0x34, 0x12])
	assert.equal(bytes.readInt16LE((FRAME_SAMPLES - 1) * 2), 32767)
})

test('subscribe(jid) for someone other than the peer gets nothing', async () => {
	const receiver = new CallReceiver(() => peer)
	const other = collect(receiver.subscribe('999@lid'))
	const mine = collect(receiver.subscribe(peer))
	receiver.frame(frameOf(LOUD))
	await flush()
	assert.equal(other.chunks.length, 0)
	assert.equal(mine.chunks.length, 1)
})

test('several subscribers each get every frame', async () => {
	const receiver = new CallReceiver(() => peer)
	const a = collect(receiver.subscribe())
	const b = collect(receiver.subscribe())
	feed(receiver, [LOUD, QUIET, LOUD])
	await flush()
	assert.equal(a.chunks.length, 3)
	assert.equal(b.chunks.length, 3)
})

test('afterSilence ends the stream once durationMs of silence accumulated', async () => {
	const receiver = new CallReceiver(() => peer)
	const out = collect(receiver.subscribe(peer, { end: { behavior: 'afterSilence', durationMs: 180 } }))
	// Loud resets the counter; the third quiet frame in a row reaches 180 ms and ends the stream.
	feed(receiver, [LOUD, QUIET, QUIET, LOUD, QUIET, QUIET, QUIET, LOUD])
	await flush()
	assert.equal(out.ended, true)
	// LOUD, Q, Q, LOUD, Q, Q were pushed; the third Q ended it and the last LOUD went nowhere.
	assert.equal(out.chunks.length, 6)
})

test('manual end keeps the stream open through silence', async () => {
	const receiver = new CallReceiver(() => peer)
	const out = collect(receiver.subscribe(peer, { end: { behavior: 'manual' } }))
	feed(receiver, new Array(50).fill(QUIET))
	await flush()
	assert.equal(out.ended, false)
	assert.equal(out.chunks.length, 50)
})

test('a destroyed subscriber stream stops receiving', async () => {
	const receiver = new CallReceiver(() => peer)
	const stream = receiver.subscribe()
	stream.destroy()
	await flush()
	receiver.frame(frameOf(LOUD))
	assert.equal(stream.readableLength, 0)
})

test('speaking emits start on the first loud frame and end after 300 ms of silence', () => {
	const receiver = new CallReceiver(() => peer)
	const events: [string, string, number][] = []
	receiver.speaking.on('start', jid => events.push(['start', jid, performance.now()]))
	receiver.speaking.on('end', jid => events.push(['end', jid, performance.now()]))

	feed(receiver, [QUIET, QUIET])
	assert.deepEqual(events, [])

	// t=120: loud, loud (last loud at t=180)
	feed(receiver, [LOUD, LOUD])
	assert.deepEqual(events, [['start', peer, 120]])
	assert.ok(receiver.speaking.users.has(peer))

	// Quiet frames at t=240..420: 60, 120, 180, 240 ms after the last loud one. No end yet.
	feed(receiver, [QUIET, QUIET, QUIET, QUIET])
	assert.equal(events.length, 1)
	// t=480 is 300 ms after t=180.
	feed(receiver, [QUIET])
	assert.deepEqual(events[1], ['end', peer, 480])
	assert.equal(receiver.speaking.users.has(peer), false)

	// Only one end per burst.
	feed(receiver, [QUIET, QUIET])
	assert.equal(events.length, 2)
})

test('speech within the hangover does not produce end/start churn', () => {
	const receiver = new CallReceiver(() => peer)
	const events: string[] = []
	receiver.speaking.on('start', () => events.push('start'))
	receiver.speaking.on('end', () => events.push('end'))
	feed(receiver, [LOUD, QUIET, QUIET, QUIET, QUIET, LOUD, QUIET, QUIET, QUIET, QUIET, QUIET])
	assert.deepEqual(events, ['start', 'end'])
})

test('speaking level threshold: quiet noise is not speech', () => {
	const receiver = new CallReceiver(() => peer)
	let starts = 0
	receiver.speaking.on('start', () => starts++)
	// 0.01 of full scale is ~328.
	feed(receiver, [200, 300])
	assert.equal(starts, 0)
	feed(receiver, [400])
	assert.equal(starts, 1)
})

test('close() ends every stream and the speaking state', async () => {
	const receiver = new CallReceiver(() => peer)
	const a = collect(receiver.subscribe())
	const b = collect(receiver.subscribe(peer, { end: { behavior: 'afterSilence', durationMs: 1000 } }))
	const ends: string[] = []
	receiver.speaking.on('end', jid => ends.push(jid))
	feed(receiver, [LOUD])
	receiver.close()
	await flush()
	assert.equal(a.ended, true)
	assert.equal(b.ended, true)
	assert.deepEqual(ends, [peer])
	assert.equal(receiver.speaking.users.size, 0)
})

test('close() without subscribers still ends speaking', () => {
	const receiver = new CallReceiver(() => peer)
	const ends: string[] = []
	receiver.speaking.on('end', jid => ends.push(jid))
	feed(receiver, [LOUD])
	receiver.close()
	assert.deepEqual(ends, [peer], 'speaking should end when the call ends even if nobody subscribed')
})

test('subscribe() without a jid keeps receiving when the peer becomes the answering device', async () => {
	let current = peer
	const receiver = new CallReceiver(() => current)
	const out = collect(receiver.subscribe())
	feed(receiver, [LOUD])
	current = '1234:2@lid'
	feed(receiver, [LOUD])
	await flush()
	assert.equal(out.chunks.length, 2)
})

test('a frame after close() is ignored', () => {
	const receiver = new CallReceiver(() => peer)
	receiver.close()
	feed(receiver, [LOUD])
	assert.equal(receiver.speaking.users.size, 0)
})
