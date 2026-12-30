import assert from 'node:assert/strict'
import { once } from 'node:events'
import { PassThrough, Readable } from 'node:stream'
import { test } from 'node:test'
import { FRAME_BYTES, FRAME_MS, FRAME_SAMPLES, FrameSplitter } from '../src/audio.js'
import { AudioResource, createAudioResource, StreamType } from '../src/resource.js'
import { flush, pcm } from './fake-wasm.js'

function ramp(samples: number, start = 0): number[] {
	return Array.from({ length: samples }, (_, i) => ((start + i) % 30000) - 15000)
}

function readAll(resource: AudioResource): Int16Array[] {
	const frames: Int16Array[] = []
	for (let frame = resource.read(); frame; frame = resource.read()) frames.push(frame)
	return frames
}

test('FrameSplitter reassembles frames from odd chunk sizes, including split samples', () => {
	const samples = ramp(FRAME_SAMPLES * 2 + 5)
	const bytes = pcm(samples)
	const splitter = new FrameSplitter()
	const frames: Int16Array[] = []
	for (let offset = 0; offset < bytes.length; ) {
		const size = Math.min(bytes.length - offset, offset % 2 ? 7 : 1001)
		frames.push(...splitter.push(bytes.subarray(offset, offset + size)))
		offset += size
	}

	assert.equal(frames.length, 2)
	assert.deepEqual(Array.from(frames[0]!), samples.slice(0, FRAME_SAMPLES))
	assert.deepEqual(Array.from(frames[1]!), samples.slice(FRAME_SAMPLES, FRAME_SAMPLES * 2))

	const last = splitter.flush()
	assert.ok(last)
	assert.equal(last.length, FRAME_SAMPLES)
	assert.deepEqual(Array.from(last.subarray(0, 5)), samples.slice(FRAME_SAMPLES * 2))
	assert.ok(last.subarray(5).every(sample => sample === 0))
	assert.equal(splitter.flush(), undefined)
})

test('FrameSplitter drops a trailing half sample on flush', () => {
	const splitter = new FrameSplitter()
	assert.deepEqual(splitter.push(Buffer.from([0x34, 0x12, 0x99])), [])
	const last = splitter.flush()
	assert.ok(last)
	assert.equal(last[0], 0x1234)
	assert.ok(last.subarray(1).every(sample => sample === 0))
})

test('AudioResource splits a stream of odd chunks into 960-sample frames and pads the last one', async () => {
	const samples = ramp(FRAME_SAMPLES * 3 + 100)
	const bytes = pcm(samples)
	const stream = new PassThrough()
	const resource = createAudioResource(stream, { inputType: StreamType.Raw, metadata: { title: 'ramp' } })
	assert.deepEqual(resource.metadata, { title: 'ramp' })
	assert.equal(resource.readable, false)
	assert.equal(resource.ended, false)

	let offset = 0
	for (const size of [1, 999, 3, 1920, 2047, 1]) {
		stream.write(bytes.subarray(offset, offset + size))
		offset += size
		await flush()
	}

	stream.write(bytes.subarray(offset))
	stream.end()
	await flush()
	await flush()
	assert.ok(resource.readable)
	const frames = readAll(resource)
	assert.equal(frames.length, Math.ceil(bytes.length / FRAME_BYTES))
	assert.equal(frames.length, 4)
	const flat = frames.flatMap(frame => Array.from(frame))
	assert.deepEqual(flat.slice(0, samples.length), samples)
	assert.ok(flat.slice(samples.length).every(sample => sample === 0))
	assert.equal(resource.ended, true)
	assert.equal(resource.readable, false)
	assert.equal(resource.playbackDuration, frames.length * FRAME_MS)
})

test('AudioResource keeps sample order across chunk boundaries', async () => {
	const samples = ramp(FRAME_SAMPLES * 2 + 1)
	const bytes = pcm(samples)
	const chunks: Buffer[] = []
	for (let offset = 0, size = 1; offset < bytes.length; offset += size, size = (size * 7 + 3) % 1500 || 1) {
		chunks.push(bytes.subarray(offset, offset + size))
	}

	const stream = Readable.from(chunks)
	const resource = createAudioResource(stream, { inputType: StreamType.Raw })
	await once(stream, 'end')
	const frames = readAll(resource)
	assert.equal(frames.length, 3)
	assert.deepEqual(Array.from(frames[0]!), samples.slice(0, FRAME_SAMPLES))
	assert.deepEqual(Array.from(frames[1]!), samples.slice(FRAME_SAMPLES, FRAME_SAMPLES * 2))
	assert.equal(frames[2]![0], samples[FRAME_SAMPLES * 2])
	assert.ok(frames[2]!.subarray(1).every(sample => sample === 0))
	assert.equal(resource.playbackDuration, 3 * FRAME_MS)
	assert.ok(resource.ended)
})

test('playbackDuration counts only frames actually read', async () => {
	const resource = createAudioResource(Readable.from([pcm(ramp(FRAME_SAMPLES * 4))]), { inputType: StreamType.Raw })
	await flush()
	assert.equal(resource.playbackDuration, 0)
	resource.read()
	resource.read()
	assert.equal(resource.playbackDuration, 2 * FRAME_MS)
})

test('inline volume scales and clamps samples', async () => {
	const samples = new Array(FRAME_SAMPLES * 3).fill(0).map((_, i) => (i < FRAME_SAMPLES ? 1001 : 20000))
	const resource = createAudioResource(Readable.from([pcm(samples)]), {
		inputType: StreamType.Raw,
		inlineVolume: true
	})
	assert.ok(resource.volume)
	assert.equal(resource.volume.volume, 1)
	await flush()

	resource.volume.setVolume(0.5)
	assert.equal(resource.volume.volume, 0.5)
	const half = resource.read()!
	assert.equal(half[0], 501)

	resource.volume.setVolume(2)
	const loud = resource.read()!
	assert.equal(loud[0], 32767)

	resource.volume.setVolume(-3)
	assert.equal(resource.volume.volume, 0)
	const silent = resource.read()!
	assert.ok(silent.every(sample => sample === 0))
})

test('volume is undefined without inlineVolume', () => {
	const resource = createAudioResource(Readable.from([]), { inputType: StreamType.Raw })
	assert.equal(resource.volume, undefined)
})

test('destroy() destroys the underlying stream', () => {
	const stream = new PassThrough()
	const resource = createAudioResource(stream, { inputType: StreamType.Raw })
	resource.destroy()
	assert.equal(stream.destroyed, true)
})

test('FrameSplitter returns nothing for a lone orphan byte on flush', () => {
	const splitter = new FrameSplitter()
	assert.equal(splitter.push(Buffer.alloc(FRAME_BYTES + 1)).length, 1)
	assert.equal(splitter.flush(), undefined)
})

test('AudioResource ends when its raw input is destroyed without an error', async () => {
	const stream = new PassThrough()
	const resource = createAudioResource(stream, { inputType: StreamType.Raw })
	stream.write(Buffer.alloc(FRAME_BYTES))
	await flush()
	stream.destroy()
	await flush()
	assert.equal(resource.error, undefined)
	assert.ok(resource.read())
	assert.equal(resource.ended, true)
})

test('large raw chunks release consumed frames and preserve order across queue compaction', async () => {
	const stream = new PassThrough()
	const resource = createAudioResource(stream, { inputType: StreamType.Raw })
	const chunk = Buffer.alloc(FRAME_BYTES * 128)
	for (let i = 0; i < 128; i++) chunk.writeInt16LE(i, i * FRAME_BYTES)
	stream.write(chunk)
	await flush()
	assert.ok(stream.isPaused())
	const first = resource.read()
	assert.ok(first)
	assert.equal(first[0], 0)
	assert.equal(resource['frames'].includes(first), false)
	for (let i = 1; i < 128; i++) assert.equal(resource.read()?.[0], i)
	assert.equal(stream.isPaused(), false)
	stream.end()
	await flush()
	assert.ok(resource.ended)
})
