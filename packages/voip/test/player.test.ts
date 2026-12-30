import assert from 'node:assert/strict'
import { PassThrough, Readable } from 'node:stream'
import { afterEach, beforeEach, test } from 'node:test'
import { FRAME_MS, FRAME_SAMPLES } from '../src/audio.js'
import { AudioPlayer, AudioPlayerStatus, createAudioPlayer, type FrameSink } from '../src/player.js'
import { createAudioResource, StreamType } from '../src/resource.js'
import { flush, pcm, useFakeClock } from './fake-wasm.js'

let clock: ReturnType<typeof useFakeClock>

beforeEach(() => {
	clock = useFakeClock()
})

afterEach(() => {
	clock.reset()
})

/** `count` frames, frame i filled with i + 1. */
function rawResource(count: number, options: { inlineVolume?: boolean } = {}) {
	const samples: number[] = []
	for (let i = 0; i < count; i++) samples.push(...new Array(FRAME_SAMPLES).fill(i + 1))
	const stream = new PassThrough()
	stream.end(pcm(samples))
	return { stream, resource: createAudioResource(stream, { inputType: StreamType.Raw, ...options }) }
}

function sink() {
	const frames: { at: number; value: number }[] = []
	const target: FrameSink = {
		ready: () => true,
		writeFrame: frame => void frames.push({ at: Date.now(), value: frame[0]! })
	}
	return { frames, target }
}

function statuses(player: AudioPlayer): string[] {
	const seen: string[] = []
	player.on('stateChange', (_old, next) => seen.push(next.status))
	return seen
}

test('Raw resource goes Idle -> Buffering -> Playing -> Idle and delivers frames every 60 ms', async () => {
	const player = createAudioPlayer()
	const seen = statuses(player)
	const perStatus: string[] = []
	for (const status of Object.values(AudioPlayerStatus)) player.on(status, () => perStatus.push(status))
	const { frames, target } = sink()
	player.subscribe(target)
	assert.equal(player.playable, 1)
	assert.equal(player.state.status, AudioPlayerStatus.Idle)

	const { resource } = rawResource(3)
	player.play(resource)
	assert.equal(player.state.status, AudioPlayerStatus.Buffering)
	assert.equal(frames.length, 0)

	await flush()
	assert.ok(resource.readable)
	clock.tick(FRAME_MS)
	assert.equal(player.state.status, AudioPlayerStatus.Playing)
	assert.equal(frames.length, 1)

	clock.tick(FRAME_MS - 1)
	assert.equal(frames.length, 1)
	clock.tick(1)
	assert.equal(frames.length, 2)
	clock.tick(FRAME_MS)
	assert.equal(frames.length, 3)
	assert.deepEqual(
		frames.map(frame => frame.value),
		[1, 2, 3]
	)
	assert.deepEqual(
		frames.map(frame => frame.at),
		[60, 120, 180]
	)

	clock.tick(FRAME_MS)
	assert.equal(player.state.status, AudioPlayerStatus.Idle)
	assert.deepEqual(seen, ['buffering', 'playing', 'idle'])
	assert.deepEqual(perStatus, ['buffering', 'playing', 'idle'])

	// Idle stops the clock.
	clock.tick(FRAME_MS * 10)
	assert.equal(frames.length, 3)
	assert.equal(resource.playbackDuration, 3 * FRAME_MS)
})

test('a resource that is already readable starts Playing and sends its first frame at once', async () => {
	const player = createAudioPlayer()
	const { frames, target } = sink()
	player.subscribe(target)
	const { resource } = rawResource(2)
	await flush()
	player.play(resource)
	assert.equal(player.state.status, AudioPlayerStatus.Playing)
	assert.equal(frames.length, 1)
	clock.tick(FRAME_MS)
	assert.equal(frames.length, 2)
})

test('stateChange carries old and new state', async () => {
	const player = createAudioPlayer()
	player.subscribe(sink().target)
	const changes: [string, string][] = []
	player.on('stateChange', (old, next) => changes.push([old.status, next.status]))
	const { resource } = rawResource(1)
	player.play(resource)
	assert.deepEqual(changes, [['idle', 'buffering']])
	assert.equal(player.state.status !== AudioPlayerStatus.Idle && player.state.resource, resource)
})

test('pause() and unpause()', async () => {
	const player = createAudioPlayer()
	const { frames, target } = sink()
	player.subscribe(target)
	const { resource } = rawResource(5)
	await flush()
	assert.equal(player.pause(), false, 'idle cannot pause')
	assert.equal(player.unpause(), false, 'idle cannot unpause')

	player.play(resource)
	assert.equal(frames.length, 1)
	assert.equal(player.pause(), true)
	assert.equal(player.state.status, AudioPlayerStatus.Paused)
	assert.equal(player.pause(), false, 'already paused')

	clock.tick(FRAME_MS * 5)
	assert.equal(frames.length, 1)
	assert.equal(resource.playbackDuration, FRAME_MS)

	assert.equal(player.unpause(), true)
	assert.equal(player.state.status, AudioPlayerStatus.Playing)
	assert.equal(player.unpause(), false, 'already playing')
	clock.tick(FRAME_MS)
	assert.equal(frames.length, 2)
	assert.deepEqual(
		frames.map(frame => frame.value),
		[1, 2]
	)
})

test('noSubscriber "pause" auto-pauses and resumes when a call subscribes', async () => {
	const player = createAudioPlayer()
	const seen = statuses(player)
	const { resource } = rawResource(3)
	await flush()
	player.play(resource)
	assert.equal(player.state.status, AudioPlayerStatus.AutoPaused)
	clock.tick(FRAME_MS * 5)
	assert.equal(resource.playbackDuration, 0)

	const { frames, target } = sink()
	player.subscribe(target)
	assert.equal(player.state.status, AudioPlayerStatus.Playing)
	clock.tick(FRAME_MS)
	assert.equal(frames.length, 1)
	assert.equal(frames[0]!.value, 1)

	player.unsubscribe(target)
	clock.tick(FRAME_MS)
	assert.equal(player.state.status, AudioPlayerStatus.AutoPaused)
	assert.deepEqual(seen, ['playing', 'autopaused', 'playing', 'autopaused'])
})

test('noSubscriber defaults to "pause"', async () => {
	const player = new AudioPlayer()
	const { resource } = rawResource(1)
	player.play(resource)
	assert.equal(player.state.status, AudioPlayerStatus.AutoPaused)
})

test('noSubscriber "play" keeps consuming the resource with nobody listening', async () => {
	const player = createAudioPlayer({ behaviors: { noSubscriber: 'play' } })
	const { resource } = rawResource(2)
	await flush()
	player.play(resource)
	assert.equal(player.state.status, AudioPlayerStatus.Playing)
	clock.tick(FRAME_MS)
	assert.equal(resource.playbackDuration, 2 * FRAME_MS)
	clock.tick(FRAME_MS)
	assert.equal(player.state.status, AudioPlayerStatus.Idle)
})

test('noSubscriber "stop" goes idle and destroys the resource', async () => {
	const player = createAudioPlayer({ behaviors: { noSubscriber: 'stop' } })
	const { resource, stream } = rawResource(2)
	await flush()
	player.play(resource)
	assert.equal(player.state.status, AudioPlayerStatus.Idle)
	assert.equal(stream.destroyed, true)
	assert.equal(resource.playbackDuration, 0)
})

test('stop() destroys the resource and goes idle', async () => {
	const player = createAudioPlayer()
	player.subscribe(sink().target)
	const { resource, stream } = rawResource(5)
	player.play(resource)
	assert.equal(player.stop(), true)
	assert.equal(player.state.status, AudioPlayerStatus.Idle)
	assert.equal(stream.destroyed, true)
	assert.equal(player.stop(), false)
	clock.tick(FRAME_MS * 3)
	assert.equal(player.state.status, AudioPlayerStatus.Idle)
})

test('play() replaces and destroys the previous resource', async () => {
	const player = createAudioPlayer()
	player.subscribe(sink().target)
	const first = rawResource(5)
	const second = rawResource(5)
	const changes: string[] = []
	player.on('stateChange', (_old, next) => changes.push(next.status))
	player.play(first.resource)
	player.play(second.resource)
	assert.equal(first.stream.destroyed, true)
	assert.equal(second.stream.destroyed, false)
	// Same status, different resource: still a state change.
	assert.deepEqual(changes, ['buffering', 'buffering'])
})

test('play() of an ended resource throws', async () => {
	const stream = Readable.from([])
	const resource = createAudioResource(stream, { inputType: StreamType.Raw })
	await flush()
	await flush()
	assert.equal(resource.ended, true)
	const player = createAudioPlayer()
	assert.throws(() => player.play(resource), /already ended/)
	assert.equal(player.state.status, AudioPlayerStatus.Idle)
})

test('inline volume scales frames on their way to the sink', async () => {
	const player = createAudioPlayer()
	const { frames, target } = sink()
	player.subscribe(target)
	const samples = new Array(FRAME_SAMPLES * 2).fill(1000)
	const resource = createAudioResource(Readable.from([pcm(samples)]), { inputType: StreamType.Raw, inlineVolume: true })
	await flush()
	resource.volume!.setVolume(0.25)
	player.play(resource)
	resource.volume!.setVolume(1.5)
	clock.tick(FRAME_MS)
	assert.deepEqual(
		frames.map(frame => frame.value),
		[250, 1500]
	)
})

test('a sink that throws stops the player and emits error', async () => {
	const player = createAudioPlayer()
	const errors: unknown[] = []
	player.on('error', error => errors.push(error))
	player.subscribe({
		ready: () => true,
		writeFrame: () => {
			throw new Error('boom')
		}
	})
	const { resource, stream } = rawResource(3)
	await flush()
	player.play(resource)
	assert.equal(errors.length, 1)
	assert.equal(player.state.status, AudioPlayerStatus.Idle)
	assert.equal(stream.destroyed, true)
})

test('a long resource survives backpressure and plays every frame in order', async () => {
	const player = createAudioPlayer()
	const { frames, target } = sink()
	player.subscribe(target)
	const { resource } = rawResource(100)
	player.play(resource)
	for (let i = 0; i < 200 && player.state.status !== AudioPlayerStatus.Idle; i++) {
		await flush()
		clock.tick(FRAME_MS)
	}

	assert.equal(player.state.status, AudioPlayerStatus.Idle)
	assert.equal(frames.length, 100)
	assert.deepEqual(
		frames.map(frame => frame.value),
		Array.from({ length: 100 }, (_, i) => i + 1)
	)
})

test('an underrun drops back to Buffering and resumes Playing when data arrives', async () => {
	const player = createAudioPlayer()
	const seen = statuses(player)
	const { frames, target } = sink()
	player.subscribe(target)
	const stream = new PassThrough()
	const resource = createAudioResource(stream, { inputType: StreamType.Raw })
	stream.write(pcm(new Array(FRAME_SAMPLES).fill(7)))
	await flush()
	player.play(resource)
	assert.equal(player.state.status, AudioPlayerStatus.Playing)
	clock.tick(FRAME_MS)
	assert.equal(player.state.status, AudioPlayerStatus.Buffering)
	stream.end(pcm(new Array(FRAME_SAMPLES).fill(8)))
	await flush()
	clock.tick(FRAME_MS)
	assert.equal(player.state.status, AudioPlayerStatus.Playing)
	clock.tick(FRAME_MS)
	assert.equal(player.state.status, AudioPlayerStatus.Idle)
	assert.deepEqual(seen, ['playing', 'buffering', 'playing', 'idle'])
	assert.deepEqual(
		frames.map(frame => frame.value),
		[7, 8]
	)
})

test('a Playing listener that pauses keeps the frame already read for unpause()', async () => {
	const player = createAudioPlayer()
	const { frames, target } = sink()
	player.subscribe(target)
	const { resource } = rawResource(3)
	player.play(resource)
	assert.equal(player.state.status, AudioPlayerStatus.Buffering)
	player.once(AudioPlayerStatus.Playing, () => player.pause())
	await flush()
	clock.tick(FRAME_MS)
	assert.equal(player.state.status, AudioPlayerStatus.Paused)
	assert.equal(frames.length, 0)
	player.unpause()
	clock.tick(FRAME_MS * 3)
	assert.deepEqual(
		frames.map(frame => frame.value),
		[1, 2, 3]
	)
})
