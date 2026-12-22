import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'
import { test } from 'node:test'
import { NalUnitType, nalType, splitAccessUnits, splitNalUnits, spsCodec } from '../src/annexb.js'
import {
	createVideoFileWriter,
	createVideoResource,
	VIDEO_CODEC,
	type VideoFrame,
	type VideoResource,
	VideoStreamType
} from '../src/video.js'

const ffmpeg = process.env.FFMPEG_PATH ?? 'ffmpeg'
const encoders = spawnSync(ffmpeg, ['-hide_banner', '-encoders'], { encoding: 'utf8' })
const skip = encoders.status !== 0 || !/libx264/.test(encoders.stdout) ? 'FFmpeg with libx264 is not installed' : false
const ffprobe = process.env.FFPROBE_PATH ?? 'ffprobe'
const hasFfprobe = spawnSync(ffprobe, ['-version']).status === 0

/** Reads every frame, calling `onFrame` after each; fails after `timeoutMs`. */
async function drain(
	resource: VideoResource<unknown>,
	onFrame: (frame: VideoFrame, index: number) => void = () => {},
	timeoutMs = 20_000
): Promise<VideoFrame[]> {
	const frames: VideoFrame[] = []
	const deadline = Date.now() + timeoutMs
	while (!resource.ended) {
		if (Date.now() > deadline) throw new Error(`timed out after ${frames.length} frames`)
		const frame = resource.read()
		if (frame) {
			frames.push(frame)
			onFrame(frame, frames.length - 1)
		} else {
			await sleep(2)
		}
	}

	assert.equal(resource.error, undefined)
	return frames
}

function testsrc(seconds: number, options: { keyframeInterval?: number } = {}) {
	return createVideoResource(`testsrc=size=320x240:rate=15:duration=${seconds}`, {
		width: 320,
		height: 240,
		fps: 15,
		inputArgs: ['-f', 'lavfi'],
		...options
	})
}

function keyframeIndexes(frames: VideoFrame[]): number[] {
	return frames.flatMap((frame, index) => (frame.keyframe ? [index] : []))
}

test(
	'encodes testsrc to Constrained Baseline access units with periodic IDRs carrying SPS and PPS',
	{ skip },
	async () => {
		const frames = await drain(testsrc(2, { keyframeInterval: 10 }))
		assert.equal(frames.length, 30)
		assert.deepEqual(keyframeIndexes(frames), [0, 10, 20])
		assert.deepEqual(
			frames.slice(0, 3).map(frame => frame.timestamp),
			[0, 6000, 12000]
		)

		for (const frame of frames) {
			const types = splitNalUnits(frame.data).map(nalType)
			assert.equal(types[0], NalUnitType.AccessUnitDelimiter)
			assert.ok(types.includes(frame.keyframe ? NalUnitType.Idr : NalUnitType.Slice))
			if (frame.keyframe) {
				assert.ok(types.includes(NalUnitType.Sps) && types.includes(NalUnitType.Pps))
				const sps = splitNalUnits(frame.data).find(nal => nalType(nal) === NalUnitType.Sps)!
				assert.equal(spsCodec(sps).codec, VIDEO_CODEC)
			}
		}

		// The resource's units are exactly what the splitter finds in their concatenation.
		const again = splitAccessUnits(Buffer.concat(frames.map(frame => frame.data)))
		assert.equal(again.length, 30)
	}
)

test('requestKeyframe restarts the encoder for an IDR soon after, without losing frames', { skip }, async () => {
	const resource = testsrc(3, { keyframeInterval: 300 })
	let requestedAt = -1
	const frames = await drain(resource, (_frame, index) => {
		if (index === 10) {
			assert.equal(resource.requestKeyframe(), true)
			requestedAt = index
		}
	})

	assert.equal(frames.length, 45)
	const keyframes = keyframeIndexes(frames)
	assert.equal(keyframes.length, 2)
	assert.equal(keyframes[0], 0)
	// Only the queued units (4) and the frames in the encoder (2) come before the forced IDR.
	assert.ok(keyframes[1]! > requestedAt && keyframes[1]! <= requestedAt + 6, `IDR at ${keyframes[1]}`)
	assert.equal(resource.requestKeyframe(), false)
})

test('Raw yuv420p input is encoded frame for frame', { skip }, async () => {
	const input = new PassThrough()
	const frame = Buffer.alloc((64 * 48 * 3) / 2, 0x80)
	input.end(Buffer.concat([frame, frame, frame]))
	const frames = await drain(
		createVideoResource(input, { width: 64, height: 48, fps: 10, inputType: VideoStreamType.Raw })
	)
	assert.equal(frames.length, 3)
	assert.deepEqual(keyframeIndexes(frames), [0])
})

test('a bad input ends the resource with an error', { skip }, async () => {
	const resource = createVideoResource('/nonexistent/input.mp4', { width: 64, height: 48 })
	const deadline = Date.now() + 10_000
	while (!resource.ended && Date.now() < deadline) await sleep(5)
	assert.ok(resource.ended)
	assert.match(String(resource.error), /FFmpeg exited/)
	assert.equal(resource.read(), undefined)
})

test('createVideoFileWriter writes received Annex-B to a playable file', { skip }, async () => {
	const dir = mkdtempSync(join(tmpdir(), 'baileys-voip-video-'))
	try {
		const frames = await drain(testsrc(1))
		const path = join(dir, 'out.mp4')
		const writer = createVideoFileWriter(path, { fps: 15 })
		for (const frame of frames) writer.write(frame.data)
		writer.end()
		await writer.finished

		if (!hasFfprobe) return
		const probe = spawnSync(
			ffprobe,
			[
				'-v',
				'error',
				'-count_frames',
				'-select_streams',
				'v:0',
				'-show_entries',
				'stream=nb_read_frames,codec_name,profile,width,height',
				'-of',
				'json',
				path
			],
			{ encoding: 'utf8' }
		)
		assert.equal(probe.status, 0, probe.stderr)
		const [stream] = JSON.parse(probe.stdout).streams
		assert.equal(stream.codec_name, 'h264')
		assert.match(stream.profile, /Baseline/)
		assert.equal(stream.width, 320)
		assert.equal(stream.height, 240)
		assert.equal(Number(stream.nb_read_frames), 15)
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('createVideoFileWriter rejects when FFmpeg fails', { skip }, async () => {
	const writer = createVideoFileWriter('/nonexistent/dir/out.mp4')
	writer.end(Buffer.from([0, 0, 0, 1, 0x67]))
	await assert.rejects(writer.finished, /FFmpeg exited/)
})
