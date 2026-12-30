import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SAMPLE_RATE } from '../src/audio.js'
import { createAudioPlayer } from '../src/player.js'
import { createAudioResource, StreamType } from '../src/resource.js'
import { loadEngine, type WasmModule } from '../src/wasm.js'
import { createLoopbackPair, makeStream, makeTonePcm } from './loopback.js'

async function createRawWasmPair(VoipEngine: WasmModule['VoipEngine'], idx: number, pcm = makeTonePcm(2.5)) {
	const player = createAudioPlayer()
	const pair = await createLoopbackPair(VoipEngine, idx)
	const close = async () => {
		player.stop()
		await pair.close()
	}
	try {
		pair.aliceCall.subscribe(player)
		player.play(createAudioResource(makeStream(pcm), { inputType: StreamType.Raw }))
		return { ...pair, close }
	} catch (error) {
		await close()
		throw error
	}
}

test('onPcm survives a throwing callback, supports unsubscribe, and hands off cleanly to pullPcm', async () => {
	const { VoipEngine } = await loadEngine()
	const pair = await createRawWasmPair(VoipEngine, 1)
	try {
		const pushed: Int16Array[] = []
		let threw = false
		let unsub!: () => void
		unsub = pair.bobWasm.onPcm(frame => {
			if (!threw) {
				threw = true
				throw new Error('user callback boom')
			}

			pushed.push(frame)
			if (pushed.length === 5) unsub()
		})

		await new Promise(r => setTimeout(r, 450))
		assert.equal(threw, true)
		assert.equal(pushed.length, 5, 'unsubscribe stops further callbacks')
		// Calling unsubscribe a second time is a safe no-op.
		unsub()

		// After unsubscribe, pullPcm continues receiving frames from the same speaker channel.
		const pulled = await pair.bobWasm.pullPcm()
		assert.ok(pulled instanceof Int16Array && pulled.length === 320, 'pullPcm receives frames after onPcm unsubscribe')
	} finally {
		await pair.close()
	}
})

// Each 20 ms frame has a different frequency. Compare spectral peaks because the codec is lossy.
const tones = Array.from({ length: 12 }, (_, i) => 300 + 200 * i)
const endTone = 2700
function frameTone(frame: Int16Array) {
	let peak = 0
	let tone = 0
	for (const hz of [...tones, endTone]) {
		let x = 0
		let y = 0
		for (const [i, sample] of frame.entries()) {
			const angle = (2 * Math.PI * hz * i) / SAMPLE_RATE
			x += sample * Math.cos(angle)
			y += sample * Math.sin(angle)
		}
		const power = x * x + y * y
		if (power > peak) {
			peak = power
			tone = hz
		}
	}
	return tone
}

test('onPcm and pullPcm each own distinct frames from the same stream', async () => {
	const { VoipEngine } = await loadEngine()
	const pcm = makeTonePcm(2.5, i => tones[Math.floor(i / (SAMPLE_RATE / 50))] ?? endTone)
	const pair = await createRawWasmPair(VoipEngine, 2, pcm)
	const pushed: number[] = []
	const pulled: number[] = []
	let pulling: Promise<void>[] = []
	let finish!: () => void
	const done = new Promise<void>(resolve => {
		finish = resolve
	})
	let timer: NodeJS.Timeout | undefined
	let stop: (() => void) | undefined
	try {
		stop = pair.bobWasm.onPcm(frame => {
			const tone = frameTone(frame)
			if (!tone) return
			if (tone === endTone) return finish()
			pushed.push(tone)
			if (pushed.length === 1) {
				pulling = Array.from({ length: 5 }, async () => {
					const next = await pair.bobWasm.pullPcm()
					if (next) pulled.push(frameTone(next))
				})
			}
		})
		await Promise.race([
			done.then(() => Promise.all(pulling)),
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error('Timed out waiting for marked frames')), 5000)
			})
		])
		assert.equal(pulled.length, 5)
		assert.ok(pushed.length > 0)
		assert.deepEqual(
			[...pushed, ...pulled].sort((a, b) => a - b),
			tones
		)
	} finally {
		clearTimeout(timer)
		stop?.()
		await pair.close()
	}
})

test('ending the call inside an onPcm callback terminates cleanly', async () => {
	const { VoipEngine } = await loadEngine()
	const pair = await createRawWasmPair(VoipEngine, 3)
	try {
		let ended = false
		let count = 0
		pair.bobWasm.onPcm(() => {
			count++
			if (count === 3 && !ended) {
				ended = true
				void pair.bobWasm.terminate()
			}
		})

		await pair.bobWasm.waitEnded()
		assert.equal(ended, true)
		assert.ok(count >= 3)
	} finally {
		await pair.close()
	}
})

test('an open relay uses replacement send and close methods', async () => {
	const { VoipEngine } = await loadEngine()
	const pair = await createRawWasmPair(VoipEngine, 4)
	let sent = 0
	let closed = 0
	try {
		for (const channel of pair.channels) {
			const { send, close } = channel
			channel.send = function (packet) {
				sent++
				send.call(this, packet)
			}
			channel.close = function () {
				closed++
				close.call(this)
			}
		}
		for (let i = 0; i < 10; i++) await pair.bobWasm.pullPcm()
	} finally {
		await pair.close()
	}
	assert.ok(sent > 0, 'replacement send was called')
	assert.ok(closed > 0, 'replacement close was called')
})

test(
	'two PCM consumers can unsubscribe independently and hand the stream back to pull',
	{ timeout: 8000 },
	async () => {
		const { VoipEngine } = await loadEngine()
		const pair = await createRawWasmPair(VoipEngine, 5)
		try {
			const counts = [0, 0]
			const consume = (index: number) =>
				new Promise<void>(resolve => {
					const stop = pair.bobWasm.onPcm(() => {
						counts[index] = counts[index]! + 1
						if (counts[index] === 3) {
							stop()
							resolve()
						}
					})
				})
			await Promise.all([consume(0), consume(1)])
			assert.ok((await pair.bobWasm.pullPcm()) instanceof Int16Array)
			assert.deepEqual(counts, [3, 3])
		} finally {
			await pair.close()
		}
	}
)
