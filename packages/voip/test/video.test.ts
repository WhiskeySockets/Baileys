import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, test } from 'node:test'
import { joinNalUnits, NalUnitType, splitNalUnits } from '../src/annexb.js'
import { entersState } from '../src/util.js'
import { createVideoPlayer, VideoPlayerStatus, type VideoFrameSink } from '../src/video-player.js'
import { VideoReceiver, type ReceivedVideoFrame } from '../src/video-receiver.js'
import { createVideoResource, VIDEO_CLOCK_RATE, type VideoFrame, VideoStreamType } from '../src/video.js'
import { flush, useFakeClock } from './fake-wasm.js'

const nal = (type: number, ...payload: number[]) => Buffer.from([0x60 | type, ...payload])
const sps = nal(NalUnitType.Sps, 66, 0xc0, 31, 0xda)
const pps = nal(NalUnitType.Pps, 0xce)
const idr = (tag: number) => nal(NalUnitType.Idr, 0x88, tag)
const slice = (tag: number) => nal(NalUnitType.Slice, 0x9a, tag)

/** An H264 passthrough resource of one IDR and `count - 1` P frames, frame i tagged i + 1. */
function h264Resource(count: number, fps = 10) {
	const nals = [sps, pps, idr(1)]
	for (let i = 1; i < count; i++) nals.push(slice(i + 1))
	const stream = new PassThrough()
	stream.end(joinNalUnits(nals))
	return createVideoResource(stream, { width: 2, height: 2, fps, inputType: VideoStreamType.H264 })
}

function tagOf(frame: VideoFrame): number {
	return splitNalUnits(frame.data).at(-1)!.at(-1)!
}

function sink(ready = () => true) {
	const frames: (VideoFrame & { at: number })[] = []
	const target: VideoFrameSink = { ready, writeVideoFrame: frame => void frames.push({ ...frame, at: Date.now() }) }
	return { frames, target }
}

let clock: ReturnType<typeof useFakeClock>

beforeEach(() => {
	clock = useFakeClock()
})

afterEach(() => {
	clock.reset()
})

test('createVideoResource validates size and rate', () => {
	const input = new PassThrough()
	assert.throws(() => createVideoResource(input, { width: 3, height: 2 }), /even/)
	assert.throws(() => createVideoResource(input, { width: 0, height: 2 }), /even/)
	assert.throws(() => createVideoResource(input, { width: 2, height: 2, fps: 0 }), /fps/)
})

test('an H264 passthrough resource yields access units with a fixed 90 kHz stride and cannot force IDRs', async () => {
	const resource = h264Resource(3, 15)
	await flush()
	const frames = [resource.read(), resource.read(), resource.read()]
	assert.equal(resource.read(), undefined)
	assert.ok(resource.ended)
	assert.deepEqual(
		frames.map(frame => [frame?.keyframe, frame?.timestamp, frame?.duration]),
		[
			[true, 0, 6000],
			[false, 6000, 6000],
			[false, 12000, 6000]
		]
	)
	// The SPS is marked Constrained Baseline with constraint_set2 too, as avc1.42E01F says.
	assert.deepEqual(splitNalUnits(frames[0]!.data), [nal(NalUnitType.Sps, 66, 0xe0, 31, 0xda), pps, idr(1)])
	assert.equal(resource.playbackDuration, 200)
	assert.equal(resource.requestKeyframe(), false)
})

test('VideoPlayer plays one access unit per frame interval and goes idle at the end', async () => {
	const player = createVideoPlayer()
	const seen: string[] = []
	player.on('stateChange', (_old, next) => seen.push(next.status))
	const { frames, target } = sink()
	player.subscribe(target)
	const resource = h264Resource(4)
	await flush()
	player.play(resource)
	assert.equal(player.state.status, VideoPlayerStatus.Playing)
	for (let i = 0; i < 6; i++) {
		clock.tick(100)
		await flush()
	}

	assert.deepEqual(frames.map(tagOf), [1, 2, 3, 4])
	assert.deepEqual(
		frames.map(frame => frame.at),
		[0, 100, 200, 300]
	)
	assert.deepEqual(
		frames.map(frame => frame.timestamp),
		[0, 9000, 18000, 27000]
	)
	assert.ok(frames[0]!.keyframe)
	assert.equal(player.state.status, VideoPlayerStatus.Idle)
	assert.deepEqual(seen, ['playing', 'idle'])
})

test('VideoPlayer keeps one timeline across resources', async () => {
	const player = createVideoPlayer()
	const { frames, target } = sink()
	player.subscribe(target)
	const first = h264Resource(2)
	const second = h264Resource(2)
	await flush()
	player.play(first)
	clock.tick(100)
	player.play(second)
	clock.tick(100)
	await flush()
	assert.deepEqual(
		frames.map(frame => frame.timestamp),
		[0, 9000, 18000]
	)
	assert.deepEqual(frames.map(tagOf), [1, 2, 1])
	player.stop()
})

test('VideoPlayer auto-pauses without a ready call and asks for an IDR when one becomes ready', async () => {
	let ready = false
	const player = createVideoPlayer()
	const { frames, target } = sink(() => ready)
	player.subscribe(target)
	const resource = h264Resource(3)
	await flush()
	let requests = 0
	resource.requestKeyframe = () => {
		requests++
		return true
	}

	player.play(resource)
	assert.equal(player.state.status, VideoPlayerStatus.AutoPaused)
	assert.equal(player.requestKeyframe(), true)
	assert.equal(requests, 1)

	ready = true
	const playing = entersState(player, VideoPlayerStatus.Playing, 1000)
	clock.tick(100)
	await playing
	assert.equal(requests, 2)
	clock.tick(100)
	assert.equal(frames.length, 1)
	player.stop()
	assert.equal(player.requestKeyframe(), false)
})

test('VideoPlayer with noSubscriber stop goes idle when nobody listens', async () => {
	const player = createVideoPlayer({ behaviors: { noSubscriber: 'stop' } })
	const resource = h264Resource(2)
	await flush()
	player.play(resource)
	assert.equal(player.state.status, VideoPlayerStatus.Idle)
	assert.ok(resource.ended)
})

function received(tag: number, keyframe: boolean, device = '1:2@lid'): ReceivedVideoFrame {
	return {
		data: joinNalUnits([keyframe ? idr(tag) : slice(tag)]),
		keyframe,
		orientation: 90,
		sender: '1@lid',
		device,
		timestamp: tag * 3000
	}
}

async function collect(stream: NodeJS.ReadableStream): Promise<Buffer> {
	const chunks: Buffer[] = []
	for await (const chunk of stream) chunks.push(chunk as Buffer)
	return Buffer.concat(chunks)
}

test('VideoReceiver waits for a keyframe, asks for one, and streams Annex-B per sender or device', async () => {
	const requests: string[] = []
	const receiver = new VideoReceiver({ requestKeyframe: jid => requests.push(jid) })
	const frames: ReceivedVideoFrame[] = []
	receiver.on('frame', frame => frames.push(frame))

	const byUser = receiver.subscribe('1@lid')
	const byDevice = receiver.video('1:2@lid', { waitForKeyframe: false })
	const other = receiver.subscribe('2@lid')
	assert.deepEqual(requests, ['1@lid', '2@lid'])

	receiver.frame(received(1, false))
	receiver.frame(received(2, false))
	// Requests while waiting are throttled to one a second.
	assert.deepEqual(requests, ['1@lid', '2@lid'])
	clock.tick(1000)
	receiver.frame(received(3, false))
	assert.deepEqual(requests, ['1@lid', '2@lid', '1@lid'])
	receiver.frame(received(4, true))
	receiver.frame(received(5, false))
	receiver.close()

	const user = splitNalUnits(await collect(byUser)).map(n => n.at(-1))
	const device = splitNalUnits(await collect(byDevice)).map(n => n.at(-1))
	assert.deepEqual(user, [4, 5])
	assert.deepEqual(device, [1, 2, 3, 4, 5])
	assert.equal((await collect(other)).length, 0)
	assert.equal(frames.length, 5)
	assert.equal(frames[0]!.orientation, 90)

	const late = receiver.subscribe('1@lid')
	assert.equal((await collect(late)).length, 0)
})

test('VIDEO_CLOCK_RATE is 90 kHz', () => {
	assert.equal(VIDEO_CLOCK_RATE, 90_000)
})
