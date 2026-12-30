import { createSocket } from 'node:dgram'
import { once } from 'node:events'
import { Readable } from 'node:stream'
import { type BinaryNode, decodeBinaryNode, encodeBinaryNode, getBinaryNodeChild } from 'baileys'
import { FRAME_SAMPLES, SAMPLE_RATE } from '../src/audio.js'
import { Call, CallStatus } from '../src/call.js'
import type { RelayChannel, RelayDialer } from '../src/host.js'
import { createUdpDialer } from '../src/relay/udp.js'
import { entersState } from '../src/util.js'
import type { WasmCall, WasmModule } from '../src/wasm.js'

export function makeTonePcm(seconds: number, frequency: (sample: number) => number = () => 300): Buffer {
	const total = Math.ceil(seconds * SAMPLE_RATE)
	const buf = Buffer.allocUnsafe(total * 2)
	for (let i = 0; i < total; i++) {
		buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * frequency(i) * i) / SAMPLE_RATE) * 10000), i * 2)
	}

	return buf
}

export function makeStream(buf: Buffer): Readable {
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

type ReceivingCall = Omit<WasmCall, 'onPcm'> & {
	onPcm(callback: (frame: Int16Array) => void): () => void
}

export async function createLoopbackPair(VoipEngine: WasmModule['VoipEngine'], idx: number) {
	const sock = createSocket('udp4')
	let aliceEngine!: InstanceType<WasmModule['VoipEngine']>
	let bobEngine!: InstanceType<WasmModule['VoipEngine']>
	let aliceCall: Call | undefined
	let bobWasm: WasmCall | undefined
	let closed = false
	let closing: Promise<void> | undefined
	async function teardown() {
		closed = true
		try {
			await Promise.allSettled([aliceCall?.hangup(), bobWasm?.terminate()])
		} finally {
			try {
				sock.close()
			} catch {}
			aliceEngine?.disconnect()
			bobEngine?.disconnect()
		}
	}

	function close() {
		closing ??= teardown()
		return closing
	}

	let setupTimer: NodeJS.Timeout | undefined
	try {
		sock.bind(0, '127.0.0.1')
		await once(sock, 'listening')
		const port = sock.address().port
		const endpoints = new Map<string, { address: string; port: number }>()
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

		const relayNode: BinaryNode = {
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

		let offerResolve!: (v: unknown) => void
		let offerReject!: (reason: unknown) => void
		const offerArrived = new Promise<unknown>((resolve, reject) => {
			offerResolve = resolve
			offerReject = reject
		})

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
						.then(offerResolve, offerReject)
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
		const timeout = new Promise<never>((_, reject) => {
			setupTimer = setTimeout(() => reject(new Error('Timed out setting up loopback call')), 5000)
		})
		const [raw, offer] = await Promise.race([Promise.all([aliceEngine.call(bobUser, false), offerArrived]), timeout])
		const outgoing = new Call(raw, 'outgoing', { kind: 'direct', video: false })
		aliceCall = outgoing
		outgoing.refresh()
		const ingested = offer as { call: { action: { call_id: string } } }
		bobWasm = await Promise.race([bobEngine.accept(ingested.call.action.call_id, false), timeout])
		await entersState(outgoing, CallStatus.Active, 5000)
		return {
			channels,
			aliceCall: outgoing,
			bobWasm: bobWasm as ReceivingCall,
			close
		}
	} catch (error) {
		await close()
		throw error
	} finally {
		clearTimeout(setupTimer)
	}
}
