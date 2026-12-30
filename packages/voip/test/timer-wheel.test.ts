import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createSocket } from 'node:dgram'
import { once } from 'node:events'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { decodeBinaryNode, encodeBinaryNode, getBinaryNodeChild } from 'baileys'
import { FRAME_SAMPLES, SAMPLE_RATE } from '../src/audio.js'
import { Call, CallStatus } from '../src/call.js'
import { createAudioPlayer } from '../src/player.js'
import { createUdpDialer } from '../src/relay/udp.js'
import { createAudioResource, StreamType } from '../src/resource.js'
import { entersState } from '../src/util.js'
import { loadEngine, type WasmModule } from '../src/wasm.js'
import { Readable } from 'node:stream'

function makeTonePcm(seconds: number, freq = 260): Buffer {
	const total = Math.ceil(seconds * SAMPLE_RATE)
	const buf = Buffer.allocUnsafe(total * 2)
	for (let i = 0; i < total; i++) {
		const t = i / SAMPLE_RATE
		buf.writeInt16LE(Math.round(Math.sin(2 * Math.PI * freq * t) * 10000), i * 2)
	}

	return buf
}

function makeStream(buf: Buffer): Readable {
	let off = 0
	const step = FRAME_SAMPLES * 2 * 4
	return new Readable({
		read() {
			if (off >= buf.length) return void this.push(null)
			const end = Math.min(off + step, buf.length)
			this.push(buf.subarray(off, end))
			off = end
		}
	})
}

async function createLoopbackCall(VoipEngine: WasmModule['VoipEngine'], idx: number) {
	const sock = createSocket('udp4')
	sock.bind(0, '127.0.0.1')
	await once(sock, 'listening')
	const port = sock.address().port
	const endpoints = new Map<string, { address: string; port: number }>()
	let closed = false

	sock.on('message', (msg, rinfo) => {
		if (closed) return
		const key = `${rinfo.address}:${rinfo.port}`
		if (!endpoints.has(key)) endpoints.set(key, { address: rinfo.address, port: rinfo.port })
		if (msg.length >= 20 && msg[4] === 0x21 && msg[5] === 0x12 && msg[6] === 0xa4 && msg[7] === 0x42) {
			const mt = (msg[0]! << 8) | msg[1]!
			const rt = mt === 0x0003 ? 0x0103 : mt === 0x0801 ? 0x0802 : 0x0101
			const resp = Buffer.alloc(20)
			resp[0] = (rt >> 8) & 0xff
			resp[1] = rt & 0xff
			resp[4] = 0x21
			resp[5] = 0x12
			resp[6] = 0xa4
			resp[7] = 0x42
			msg.copy(resp, 8, 8, 20)
			sock.send(resp, rinfo.port, rinfo.address)
			return
		}

		for (const [k, other] of endpoints) {
			if (k !== key) sock.send(Buffer.from(msg), other.port, other.address)
		}
	})

	const relayNode = {
		tag: 'relay',
		attrs: {},
		content: [
			{
				tag: 'key',
				attrs: {},
				content: Buffer.from(Buffer.from('0123456789abcdef0123456789abcdef').toString('base64'))
			},
			{ tag: 'warp_mi_tag_len', attrs: {}, content: Buffer.from('4') },
			{ tag: 'token', attrs: { id: '0' }, content: Buffer.from([0xaa, 0xbb, 0xcc, 0xdd]) },
			{
				tag: 'te2',
				attrs: { relay_id: '1', relay_name: 'local', token_id: '0' },
				content: Buffer.from([127, 0, 0, 1, (port >> 8) & 0xff, port & 0xff])
			}
		]
	}

	const dialRelay = createUdpDialer()
	const makeHost = (
		ownLid: string,
		ownPn: string,
		onSend: (node: ReturnType<typeof decodeBinaryNode> extends Promise<infer T> ? T : never) => void
	) => {
		let req = 0
		const waiters = new Map<string, (b: Uint8Array) => void>()
		return {
			waiters,
			deliverAck(id: string, node: Parameters<typeof encodeBinaryNode>[0]) {
				const r = waiters.get(id)
				if (r) {
					waiters.delete(id)
					r(Uint8Array.from(encodeBinaryNode(node)))
				}
			},
			host: {
				ownLid: () => ownLid,
				ownPn: () => ownPn,
				isConnected: () => true,
				generateRequestId: () => `r${idx}n${++req}`,
				namespaceAlias: async () => undefined,
				learnIdentity: async () => {},
				resolvePeer: async (jid: string) => jid.replace(/:\d+@/, '@'),
				prepareKeys: async (peer: string, pt: Uint8Array) => {
					const dev = peer.replace('@', ':1@')
					return {
						deviceKeys: [{ jid: dev, type: 'msg' as const, ciphertext: Uint8Array.from(pt) }],
						ringDevices: [dev]
					}
				},
				userDevices: async (users: string[]) => users.map(u => u.replace('@', ':1@')),
				groupParticipants: async () => [],
				encryptForDevices: async (devices: string[], pt: Uint8Array) => ({
					deviceKeys: devices.map(jid => ({ jid, type: 'msg' as const, ciphertext: Uint8Array.from(pt) })),
					ringDevices: devices
				}),
				decrypt: async (_from: string, _type: string, ct: Uint8Array) => Uint8Array.from(ct),
				readToken: async () => undefined,
				issueToken: async () => {},
				async sendNode(bytes: Uint8Array) {
					onSend(await decodeBinaryNode(Buffer.from(bytes)))
				},
				watchAck(id: string) {
					let cancel!: () => void
					const promise = new Promise<Uint8Array>((resolve, reject) => {
						waiters.set(id, resolve)
						cancel = () => {
							waiters.delete(id)
							reject(new Error('cancelled'))
						}
					})
					promise.catch(() => {})
					return { promise, cancel }
				},
				dialRelay
			}
		}
	}

	const aliceDev = `${30000 + idx}:1@lid`
	const bobUser = `${40000 + idx}@lid`
	const bobDev = `${40000 + idx}:1@lid`
	let aliceEngine!: InstanceType<WasmModule['VoipEngine']>
	let bobEngine!: InstanceType<WasmModule['VoipEngine']>
	let offerResolve!: (v: unknown) => void
	const offerArrived = new Promise<unknown>(r => (offerResolve = r))

	const aliceHost = makeHost(aliceDev, `15553${idx}:1@s.whatsapp.net`, node => {
		const id = node.attrs?.id
		if (node.tag === 'call') {
			const offer = getBinaryNodeChild(node, 'offer')
			if (offer && id) {
				aliceHost.deliverAck(id, { tag: 'ack', attrs: { id, class: 'call', type: 'offer' }, content: [relayNode] })
				const dest = getBinaryNodeChild(offer, 'destination')
				const toNode = dest ? getBinaryNodeChild(dest, 'to') : undefined
				const enc = toNode ? getBinaryNodeChild(toNode, 'enc') : getBinaryNodeChild(offer, 'enc')
				const children = Array.isArray(offer.content) ? offer.content.filter(c => c.tag !== 'destination') : []
				if (enc) children.push(enc)
				void bobEngine
					.ingest(
						encodeBinaryNode({
							tag: 'call',
							attrs: { from: aliceDev, id: `s${idx}${id}`, t: String(Math.floor(Date.now() / 1000)) },
							content: [{ tag: 'offer', attrs: { ...offer.attrs }, content: children }, relayNode]
						})
					)
					.then(offerResolve)
				return
			}

			if (id && aliceHost.waiters.has(id)) aliceHost.deliverAck(id, { tag: 'ack', attrs: { id, class: 'call' } })
			void bobEngine
				.ingest(
					encodeBinaryNode({
						tag: 'call',
						attrs: { from: aliceDev, id: `s${idx}${id ?? '0'}`, t: String(Math.floor(Date.now() / 1000)) },
						content: node.content
					})
				)
				.catch(() => {})
		}
	})

	const bobHost = makeHost(bobDev, `15554${idx}:1@s.whatsapp.net`, node => {
		const id = node.attrs?.id
		if (node.tag === 'call') {
			if (id && bobHost.waiters.has(id)) bobHost.deliverAck(id, { tag: 'ack', attrs: { id, class: 'call' } })
			void aliceEngine
				.ingest(
					encodeBinaryNode({
						tag: 'call',
						attrs: { from: bobDev, id: `s${idx}${id ?? '0'}`, t: String(Math.floor(Date.now() / 1000)) },
						content: node.content
					})
				)
				.catch(() => {})
		}
	})

	aliceEngine = new VoipEngine(aliceHost.host)
	bobEngine = new VoipEngine(bobHost.host)

	const aliceWasm = await aliceEngine.call(bobUser, false)
	const aliceCall = new Call(aliceWasm, 'outgoing', { kind: 'direct', video: false })
	aliceCall.refresh()
	const ingested = (await offerArrived) as { call: { action: { call_id: string } } }
	const bobWasm = await bobEngine.accept(ingested.call.action.call_id, false)
	const bobCall = new Call(bobWasm, 'incoming', { kind: 'direct', video: false })
	bobCall.refresh()
	await Promise.all([entersState(aliceCall, CallStatus.Active, 5_000), entersState(bobCall, CallStatus.Active, 5_000)])

	return {
		aliceCall,
		bobCall,
		async close() {
			await Promise.allSettled([aliceCall.hangup(), bobCall.hangup()])
			closed = true
			try {
				sock.close()
			} catch {}
			aliceEngine.disconnect()
			bobEngine.disconnect()
		}
	}
}

test('shared timer wheel serves staggered concurrent calls, mid-callback hangup, and add/cancel while firing', async () => {
	const { VoipEngine } = await loadEngine()
	const pcm = makeTonePcm(2.5)

	// Start 3 calls staggered by 7 ms so their 20 ms playout deadlines interleave.
	const c1 = await createLoopbackCall(VoipEngine, 1)
	await new Promise(r => setTimeout(r, 7))
	const c2 = await createLoopbackCall(VoipEngine, 2)
	await new Promise(r => setTimeout(r, 7))
	const c3 = await createLoopbackCall(VoipEngine, 3)

	const players = [c1, c2, c3].flatMap(c => {
		const pA = createAudioPlayer()
		const pB = createAudioPlayer()
		c.aliceCall.subscribe(pA)
		c.bobCall.subscribe(pB)
		pA.play(createAudioResource(makeStream(pcm), { inputType: StreamType.Raw }))
		pB.play(createAudioResource(makeStream(pcm), { inputType: StreamType.Raw }))
		return [pA, pB]
	})

	let c1Frames = 0
	let c2Frames = 0
	let c3Frames = 0
	let c4Frames = 0
	let c4: Awaited<ReturnType<typeof createLoopbackCall>> | undefined
	let c1HungUp = false
	const c3Gaps: number[] = []
	let lastC3 = 0

	// End c1 directly inside its timer-driven audio callback; spawn c4 while timers are firing.
	c1.bobCall.receiver.subscribe().on('data', () => {
		c1Frames++
		if (c1Frames === 5 && !c1HungUp) {
			c1HungUp = true
			void c1.close()
			void createLoopbackCall(VoipEngine, 4).then(created => {
				c4 = created
				const pA = createAudioPlayer()
				created.aliceCall.subscribe(pA)
				pA.play(createAudioResource(makeStream(pcm), { inputType: StreamType.Raw }))
				players.push(pA)
				created.bobCall.receiver.subscribe().on('data', () => c4Frames++)
			})
		}
	})

	// Listener that throws on c2 must not starve c3 or c4.
	c2.bobCall.receiver.speaking.once('start', () => {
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
	assert.ok(c1HungUp, 'c1 should have hung up inside callback')
	assert.ok(c2Frames >= 20, `c2 should keep receiving frames, got ${c2Frames}`)
	assert.ok(c3Frames >= 20, `c3 should keep receiving frames, got ${c3Frames}`)
	assert.ok(c4Frames >= 5, `c4 added while firing should receive frames, got ${c4Frames}`)

	// Check no severe wakeup starvation on 20 ms playout ticks.
	const maxGap = Math.max(...c3Gaps)
	assert.ok(maxGap < 120, `unexpectedly large playout gap: ${maxGap.toFixed(1)} ms`)

	for (const p of players) p.stop()
	await Promise.all([c2.close(), c3.close(), c4?.close()])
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
