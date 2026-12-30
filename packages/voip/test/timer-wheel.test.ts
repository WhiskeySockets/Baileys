import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Call, CallStatus } from '../src/call.js'
import { createAudioPlayer } from '../src/player.js'
import { createAudioResource, StreamType } from '../src/resource.js'
import { entersState } from '../src/util.js'
import { loadEngine } from '../src/wasm.js'
import { createLoopbackPair, makeStream, makeTonePcm } from './loopback.js'

test('shared timer wheel serves staggered concurrent calls, mid-callback hangup, and add/cancel while firing', async () => {
	const { VoipEngine } = await loadEngine()
	const pcm = makeTonePcm(2.5, () => 260)
	const pairs: Awaited<ReturnType<typeof createLoopbackPair>>[] = []
	const players: ReturnType<typeof createAudioPlayer>[] = []
	let fourth: Promise<void> | undefined
	let tearingDown = false
	async function open(idx: number) {
		const pair = await createLoopbackPair(VoipEngine, idx)
		pairs.push(pair)
		const bobCall = new Call(pair.bobWasm, 'incoming', { kind: 'direct', video: false })
		bobCall.refresh()
		await entersState(bobCall, CallStatus.Active, 5000)
		return { ...pair, bobCall }
	}
	function play(call: Call) {
		const player = createAudioPlayer()
		players.push(player)
		call.subscribe(player)
		player.play(createAudioResource(makeStream(pcm), { inputType: StreamType.Raw }))
	}
	try {
		// Start 3 calls staggered by 7 ms so their 20 ms playout deadlines interleave.
		const c1 = await open(1)
		await new Promise(r => setTimeout(r, 7))
		const c2 = await open(2)
		await new Promise(r => setTimeout(r, 7))
		const c3 = await open(3)

		for (const pair of [c1, c2, c3]) {
			play(pair.aliceCall)
			play(pair.bobCall)
		}

		let c1Frames = 0
		let c2Frames = 0
		let c3Frames = 0
		let c4Frames = 0
		let c1HungUp = false
		const c3Gaps: number[] = []
		let lastC3 = 0

		// End c1 directly inside its timer-driven audio callback; spawn c4 while timers are firing.
		c1.bobCall.receiver.subscribe().on('data', () => {
			c1Frames++
			if (c1Frames === 5 && !tearingDown) {
				c1HungUp = true
				void c1.close().catch(() => {})
				fourth = open(4).then(created => {
					play(created.aliceCall)
					created.bobCall.receiver.subscribe().on('data', () => c4Frames++)
				})
				// Observe failures immediately and propagate them when the measurement ends.
				void fourth.catch(() => {})
			}
		})

		// Listener that throws on c2 must not starve c3 or c4.
		let listenerThrew = false
		c2.bobCall.receiver.speaking.once('start', () => {
			listenerThrew = true
			throw new Error('speaking listener failed')
		})
		c2.bobCall.receiver.subscribe().on('data', () => c2Frames++)
		c3.bobCall.receiver.subscribe().on('data', () => {
			const now = performance.now()
			if (lastC3 > 0) c3Gaps.push(now - lastC3)
			lastC3 = now
			c3Frames++
		})

		await new Promise(r => setTimeout(r, 900))
		await fourth
		assert.ok(c1HungUp, 'c1 should have hung up inside callback')
		assert.ok(listenerThrew, 'the throwing listener on c2 should have run')
		assert.ok(c2Frames >= 20, `c2 should keep receiving frames, got ${c2Frames}`)
		assert.ok(c3Frames >= 20, `c3 should keep receiving frames, got ${c3Frames}`)
		assert.ok(c4Frames >= 5, `c4 added while firing should receive frames, got ${c4Frames}`)

		// Frames play every 20 ms. The median, as a busy machine can delay a single one.
		const medianGap = c3Gaps.sort((a, b) => a - b)[c3Gaps.length >> 1]!
		assert.ok(medianGap < 40, `frames should keep their pace, got ${medianGap.toFixed(1)} ms between them`)
	} finally {
		tearingDown = true
		await Promise.allSettled([fourth])
		for (const player of players) player.stop()
		await Promise.all(pairs.map(pair => pair.close()))
	}
})

test('event loop exits naturally after the last call ends (no lingering timer handles)', () => {
	const wasmUrl = new URL('../src/wasm.ts', import.meta.url).href
	const script = `
		const { loadEngine } = await import(${JSON.stringify(wasmUrl)});
		const { VoipEngine } = await loadEngine();
		const host = {
			ownLid: () => '1:1@lid', ownPn: () => '2:1@s.whatsapp.net', isConnected: () => true,
			generateRequestId: () => 'r1', namespaceAlias: async () => undefined, learnIdentity: async () => {},
			resolvePeer: async j => j, prepareKeys: async () => ({ deviceKeys: [{ jid: '3:1@lid', type: 'msg', ciphertext: Uint8Array.of(1) }], ringDevices: ['3:1@lid'] }),
			userDevices: async () => [], groupParticipants: async () => [], encryptForDevices: async () => ({ deviceKeys: [], ringDevices: [] }),
			decrypt: async () => new Uint8Array(32), readToken: async () => undefined, issueToken: async () => {},
			sendNode: async () => {}, watchAck: () => ({ promise: new Promise(() => {}), cancel: () => {} }),
			dialRelay: async () => { throw new Error('unused'); }
		};
		const engine = new VoipEngine(host);
		const call = await engine.call('3@lid', false);
		await new Promise(r => setTimeout(r, 80));
		await call.terminate();
		engine.disconnect();
	`
	const res = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
		cwd: fileURLToPath(new URL('..', import.meta.url)),
		timeout: 5_000,
		encoding: 'utf8'
	})
	assert.equal(res.status, 0, `child process failed or hung: ${res.stderr}`)
})
