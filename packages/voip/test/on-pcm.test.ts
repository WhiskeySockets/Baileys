import assert from 'node:assert/strict'
import { createSocket } from 'node:dgram'
import { once } from 'node:events'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { decodeBinaryNode, encodeBinaryNode, getBinaryNodeChild } from 'baileys'
import { FRAME_SAMPLES, SAMPLE_RATE } from '../src/audio.js'
import { Call, CallStatus } from '../src/call.js'
import type { RelayChannel, RelayDialer } from '../src/host.js'
import { createAudioPlayer } from '../src/player.js'
import { createUdpDialer } from '../src/relay/udp.js'
import { createAudioResource, StreamType } from '../src/resource.js'
import { entersState } from '../src/util.js'
import { loadEngine, type WasmCall, type WasmModule } from '../src/wasm.js'

function makeTonePcm(seconds: number, freq = 300): Buffer {
	const total = Math.ceil(seconds * SAMPLE_RATE)
	const buf = Buffer.allocUnsafe(total * 2)
	for (let i = 0; i < total; i++) {
		buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * freq * i) / SAMPLE_RATE) * 10000), i * 2)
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

async function createRawWasmPair(VoipEngine: WasmModule['VoipEngine'], idx: number) {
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

	const udp = createUdpDialer()
	const channels: RelayChannel[] = []
	const dialRelay: RelayDialer = async (endpoint, events) => {
		const channel = await udp(endpoint, events)
		channels.push(channel)
		return channel
	}
	const makeHost = (
		ownLid: string,
		ownPn: string,
		onSend: (node: Awaited<ReturnType<typeof decodeBinaryNode>>) => void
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
				generateRequestId: () => `p${idx}n${++req}`,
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

	const aliceDev = `${50000 + idx}:1@lid`
	const bobUser = `${60000 + idx}@lid`
	const bobDev = `${60000 + idx}:1@lid`
	let aliceEngine!: InstanceType<WasmModule['VoipEngine']>
	let bobEngine!: InstanceType<WasmModule['VoipEngine']>
	let offerResolve!: (v: unknown) => void
	const offerArrived = new Promise<unknown>(r => (offerResolve = r))

	const aliceHost = makeHost(aliceDev, `15555${idx}:1@s.whatsapp.net`, node => {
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
							attrs: { from: aliceDev, id: `sp${idx}${id}`, t: String(Math.floor(Date.now() / 1000)) },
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
						attrs: { from: aliceDev, id: `sp${idx}${id ?? '0'}`, t: String(Math.floor(Date.now() / 1000)) },
						content: node.content
					})
				)
				.catch(() => {})
		}
	})

	const bobHost = makeHost(bobDev, `15556${idx}:1@s.whatsapp.net`, node => {
		const id = node.attrs?.id
		if (node.tag === 'call') {
			if (id && bobHost.waiters.has(id)) bobHost.deliverAck(id, { tag: 'ack', attrs: { id, class: 'call' } })
			void aliceEngine
				.ingest(
					encodeBinaryNode({
						tag: 'call',
						attrs: { from: bobDev, id: `sp${idx}${id ?? '0'}`, t: String(Math.floor(Date.now() / 1000)) },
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

	// Wait until Alice sees Active (so both relays are allocated and media flows).
	await entersState(aliceCall, CallStatus.Active, 5_000)

	const player = createAudioPlayer()
	aliceCall.subscribe(player)
	player.play(createAudioResource(makeStream(makeTonePcm(2.5)), { inputType: StreamType.Raw }))

	return {
		channels,
		aliceCall,
		bobWasm: bobWasm as WasmCall & { onPcm: (cb: (f: Int16Array) => void) => () => void },
		async close() {
			player.stop()
			await Promise.allSettled([aliceCall.hangup(), bobWasm.terminate()])
			closed = true
			try {
				sock.close()
			} catch {}
			aliceEngine.disconnect()
			bobEngine.disconnect()
		}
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

test('onPcm and pullPcm used concurrently share the stream without deadlocking or duplicating frames', async () => {
	const { VoipEngine } = await loadEngine()
	const pair = await createRawWasmPair(VoipEngine, 2)
	try {
		let fromPush = 0
		let fromPull = 0
		const unsub = pair.bobWasm.onPcm(() => {
			fromPush++
		})
		const pulling = (async () => {
			for (let i = 0; i < 5; i++) {
				const f = await pair.bobWasm.pullPcm()
				if (!f) break
				fromPull++
			}
		})()

		await new Promise(r => setTimeout(r, 450))
		unsub()
		await pulling
		assert.ok(fromPush + fromPull >= 5, `expected frames delivered across push (${fromPush}) + pull (${fromPull})`)
	} finally {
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
