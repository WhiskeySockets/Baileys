import { jest } from '@jest/globals'
import { createRequire } from 'module'
import { proto } from 'protococktail'
import { Worker } from 'worker_threads'
import type { ConnectionState } from '../../Types'
import { type BinaryNode, decodeBinaryNode } from '../../WABinary'

/** What the server sends back is what the client sent, so the client's side makes the answers out of its own pings */
jest.unstable_mockModule('../../Utils/noise-handler', () => ({
	verifyNoiseCertificateChain: () => {},
	makeNoiseHandler: () => {
		let isGreeted = false
		return {
			encodeFrame: (data: Uint8Array) => data,
			encrypt: (data: Uint8Array) => data,
			processHandshake: () => new Uint8Array(),
			finishInit: async () => {},
			decodeFrame: async (data: Uint8Array, onFrame: (frame: BinaryNode | Uint8Array) => void) => {
				if (!isGreeted) {
					isGreeted = true
					return onFrame(proto.HandshakeMessage.encode({ serverHello: {} }).finish())
				}

				if (data.length === 1) return onFrame({ tag: 'presence', attrs: { from: '15550000002@s.whatsapp.net' } })

				const node = await decodeBinaryNode(Buffer.from(data)).catch(() => undefined)
				if (node?.attrs.xmlns === 'w:p') {
					onFrame({ tag: 'iq', attrs: { from: 's.whatsapp.net', type: 'result', id: node.attrs.id! } })
				}
			}
		}
	}
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeSocket } = await import('../../Socket/socket')
const { DisconnectReason } = await import('../../Types')
const { makeSession } = await import('../TestUtils/session')

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/** Blocks the process at the point of the event loop after which timers come before anything that has arrived */
const block = async (ms: number) => {
	await new Promise(resolve => setImmediate(resolve))
	const end = performance.now() + ms
	while (performance.now() < end);
}

/**
 * A server in a thread of its own, which goes on while the main thread is blocked. From the first message to the thread
 * on, only connections to `/answering` and `/late` get answers, the latter after 50 ms. Those to `/talking` get other frames, and those to `/closing` are cut
 * a second later.
 */
const SERVER = `
const { parentPort, workerData } = require('worker_threads')
const { WebSocketServer } = require(workerData)
const server = new WebSocketServer({ host: '127.0.0.1', port: 0 }, () => parentPort.postMessage(server.address().port))
const paths = new Map()
let isBlocked = false
server.on('connection', (socket, request) => {
	paths.set(socket, request.url)
	socket.on('error', () => {})
	socket.on('message', data => {
		if (request.url === '/late') setTimeout(() => socket.send(data), 50)
		else if (!isBlocked || request.url === '/answering') socket.send(data)
	})
})
parentPort.on('message', () => {
	isBlocked = true
	setInterval(() => {
		for (const [socket, path] of paths) if (path === '/talking') socket.send(Buffer.from('x'))
	}, 50)
	setTimeout(() => {
		for (const [socket, path] of paths) if (path === '/closing') socket.terminate()
	}, 1000)
})
`

describe('keep-alive after the process stood still', () => {
	it('keeps healthy connections and ends the others', async () => {
		const server = new Worker(SERVER, {
			eval: true,
			workerData: createRequire(process.cwd() + '/package.json').resolve('ws')
		})
		const port = await new Promise<number>(resolve => server.once('message', resolve))
		const cleanups: (() => Promise<unknown>)[] = [() => server.terminate()]

		const connect = async (path: string, keepAliveIntervalMs: number) => {
			const { state, clear } = await makeSession()
			state.creds.me = { id: '15550000001:1@s.whatsapp.net', name: 'Test User' }
			const sock = makeSocket({
				...DEFAULT_CONNECTION_CONFIG,
				auth: state,
				waWebSocketUrl: `ws://127.0.0.1:${port}${path}`,
				keepAliveIntervalMs
			})
			cleanups.unshift(async () => {
				await sock.destroy()
				await clear()
			})
			const result: {
				path: string
				lastDisconnect?: ConnectionState['lastDisconnect']
				closedAt?: number
				onSend?: () => void
			} = { path }
			const opened = new Promise<void>(resolve => sock.ws.once('open', () => resolve()))
			sock.ev.on('connection.update', ({ connection, lastDisconnect }) => {
				if (connection !== 'close') return
				result.lastDisconnect = lastDisconnect
				result.closedAt = performance.now()
			})
			const send = sock.ws.send.bind(sock.ws)
			sock.ws.send = (...args) => {
				result.onSend?.()
				return send(...args)
			}

			await opened
			return result
		}

		try {
			const slow = await connect('/late', 5_500)
			const settled = sleep(5_000)
			const healthy = await Promise.all([1, 100, 100].map(interval => connect('/answering', interval)))
			const silent = await connect('/silent', 100)
			const talking = await connect('/talking', 100)
			const closing = await connect('/closing', 100)
			await settled
			expect([slow, ...healthy, silent, talking, closing].filter(result => result.closedAt)).toEqual([])

			server.postMessage('blocked')
			// the first ping goes out just before the block, which ends a little after the second one is due
			await new Promise<void>(resolve => (slow.onSend = resolve))
			await block(5_600)
			const resumedAt = performance.now()
			// it keeps stopping while the connections are checked
			for (let i = 0; i < 25 && !talking.closedAt; i++) {
				await sleep(20)
				await block(1_100)
			}

			await sleep(300)
			expect([slow, ...healthy].filter(result => result.closedAt)).toEqual([])
			expect(silent.lastDisconnect?.error).toMatchObject({
				message: 'Connection was lost',
				output: { statusCode: DisconnectReason.connectionLost }
			})
			expect(talking.lastDisconnect?.error).toMatchObject({ message: 'Connection was lost' })
			// the server still gets most of its 5 seconds: the block counts as one of them at most
			expect(silent.closedAt! - resumedAt).toBeGreaterThan(3_000)
			// a cut connection is noticed without waiting for an answer
			expect(closing.closedAt).toBeLessThan(silent.closedAt!)
		} finally {
			await Promise.all(cleanups.map(cleanup => cleanup()))
		}
	}, 60_000)
})
