import { jest } from '@jest/globals'
import { createHash } from 'crypto'
import * as http from 'http'
import { Agent } from 'https'
import type { AddressInfo } from 'net'
import P from 'pino'
import type { Duplex } from 'stream'
import { URL } from 'url'
import makeWASocket from '../../../index'
import { WebSocketClient } from '../../../Socket/Client'
import type { SocketConfig } from '../../../Types'
import { initAuthCreds } from '../../../Utils/auth-utils'
import { getCodeFromWSError } from '../../../Utils/generics'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

describe('WebSocketClient', () => {
	it.each([
		['a Headers instance', new Headers({ 'X-Trace': 'trace-1' })],
		['a list of pairs', [['X-Trace', 'trace-1']] as [string, string][]],
		['a plain object', { 'X-Trace': 'trace-1' }]
	])('sends the configured headers given as %s', async (_, headers) => {
		server = http.createServer()
		const received = new Promise<http.IncomingHttpHeaders>(resolve => {
			server!.on('upgrade', (req, socket) => {
				resolve(req.headers)
				socket.destroy()
			})
		})
		await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve))
		const { port } = server.address() as AddressInfo
		const client = new WebSocketClient(new URL(`ws://127.0.0.1:${port}/ws/chat`), {
			connectTimeoutMs: 20_000,
			options: { headers }
		} as SocketConfig)
		client.on('error', () => {})
		client.connect()

		expect(await received).toMatchObject({ 'x-trace': 'trace-1', origin: 'https://web.whatsapp.com' })
	})

	let server: http.Server | undefined

	afterEach(async () => {
		await new Promise<void>(resolve => (server ? server.close(() => resolve()) : resolve()))
		server = undefined
	})

	it('emits an error when the upgrade gets a non-101 response and the server closes the connection', async () => {
		server = http.createServer((_req, res) => {
			res.writeHead(503, { Connection: 'close' })
			res.end('Service Unavailable')
		})
		await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve))
		const { port } = server.address() as AddressInfo

		const client = new WebSocketClient(new URL(`ws://127.0.0.1:${port}/ws/chat`), {
			connectTimeoutMs: 20_000
		} as SocketConfig)

		const error = await new Promise<Error>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error('no error emitted, socket is stuck in CONNECTING')), 2_000)
			client.once('error', (err: Error) => {
				clearTimeout(timer)
				resolve(err)
			})
			client.connect()
		})

		expect(getCodeFromWSError(error)).toBe(503)
		expect(client.isConnecting).toBe(false)
	})

	it('counts the bytes of a message that is still arriving, where the runtime tells', async () => {
		server = http.createServer()
		let peer!: Duplex
		server.on('upgrade', (req, socket) => {
			socket.on('error', () => {})
			const accept = createHash('sha1')
				.update(req.headers['sec-websocket-key'] + WS_GUID)
				.digest('base64')
			socket.write(
				`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
			)
			peer = socket
		})
		await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve))
		const { port } = server.address() as AddressInfo
		const client = new WebSocketClient(new URL(`ws://127.0.0.1:${port}/ws/chat`), {
			connectTimeoutMs: 20_000
		} as SocketConfig)
		const onMessage = jest.fn()
		client.on('message', onMessage)
		expect(client.bytesReceived).toBeUndefined()
		client.connect()
		await new Promise(resolve => client.once('open', resolve))
		const before = client.bytesReceived
		// a frame of 1000 bytes, of which half arrives for now
		peer.write(Buffer.concat([Buffer.from([0x82, 126, 1_000 >> 8, 1_000 & 255]), Buffer.alloc(500)]))
		await new Promise(resolve => setTimeout(resolve, 100))
		expect(onMessage).not.toHaveBeenCalled()
		if (process.versions.bun) expect(client.bytesReceived).toBeUndefined()
		else expect(client.bytesReceived! - before!).toBe(504)

		const received = new Promise(resolve => client.once('message', resolve))
		peer.write(Buffer.alloc(500))
		await received
		;(client as unknown as { socket: { terminate(): void } }).socket.terminate()
		await client.close()
		peer.destroy()
		expect(client.bytesReceived).toBeUndefined()
	})

	it('terminates and resolves close() promptly when a peer stops answering close frames', async () => {
		const peerSockets: Duplex[] = []
		server = http.createServer()
		server.on('upgrade', (req, socket) => {
			peerSockets.push(socket)
			const key = req.headers['sec-websocket-key']
			const accept = createHash('sha1').update(`${key}${WS_GUID}`).digest('base64')
			socket.write(
				'HTTP/1.1 101 Switching Protocols\r\n' +
					'Upgrade: websocket\r\n' +
					'Connection: Upgrade\r\n' +
					`Sec-WebSocket-Accept: ${accept}\r\n\r\n`
			)
			// Blackhole the server side: never reply to WebSocket close frames
			socket.pause()
		})
		await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve))
		const { port } = server.address() as AddressInfo

		const client = new WebSocketClient(new URL(`ws://127.0.0.1:${port}/ws/chat`), {
			connectTimeoutMs: 20_000
		} as SocketConfig)

		try {
			await new Promise<void>((resolve, reject) => {
				client.once('open', resolve)
				client.once('error', reject)
				client.connect()
			})

			const started = Date.now()
			let timer: ReturnType<typeof setTimeout> | undefined
			try {
				await Promise.race([
					client.close(),
					new Promise<never>((_, reject) => {
						timer = setTimeout(() => reject(new Error('close() stalled waiting for dead peer')), 4_000)
					})
				])
			} finally {
				clearTimeout(timer)
			}

			expect(Date.now() - started).toBeLessThan(4_000)
			expect(client.isClosed).toBe(true)
		} finally {
			for (const s of peerSockets) s.destroy()
		}
	}, 10_000)

	it('invokes send() callback with an error when the socket is not connected', async () => {
		const client = new WebSocketClient(new URL('ws://127.0.0.1:1/ws/chat'), {
			connectTimeoutMs: 20_000
		} as SocketConfig)

		const callback = jest.fn()
		expect(client.send(new Uint8Array([1, 2, 3]), callback)).toBe(false)
		expect(callback).toHaveBeenCalledTimes(1)
		expect(callback).toHaveBeenCalledWith(expect.any(Error))
	})

	describe('with an agent on Bun', () => {
		const originalBunVersion = process.versions.bun

		afterEach(() => {
			if (originalBunVersion === undefined) {
				delete process.versions.bun
			} else {
				process.versions.bun = originalBunVersion
			}
		})

		const makeClient = (agent?: http.Agent) =>
			new WebSocketClient(new URL('ws://127.0.0.1:1/ws/chat'), {
				connectTimeoutMs: 1_000,
				agent
			} as unknown as SocketConfig)

		it.each(['1.3.14', '1.4.3', '0.9.9'])('refuses to connect on %s, which ignores the agent', version => {
			process.versions.bun = version
			expect(() => makeClient(new http.Agent())).toThrow('skip your proxy')
		})

		it('refuses in makeWASocket, before a connection or a Signal repository exists', () => {
			process.versions.bun = '1.4.3'
			const makeSignalRepository = jest.fn<SocketConfig['makeSignalRepository']>()
			expect(() =>
				makeWASocket({
					auth: { creds: initAuthCreds(), keys: { get: async () => ({}), set: async () => {} } },
					agent: new Agent(),
					autoConnect: false,
					logger: P({ level: 'silent' }),
					makeSignalRepository
				})
			).toThrow('skip your proxy')
			expect(makeSignalRepository).not.toHaveBeenCalled()
		})

		it.each(['1.4.4', '1.4.10', '1.5.0', '1.5.0-canary.1', '2.0.0'])('connects on %s', async version => {
			process.versions.bun = version
			const client = makeClient(new http.Agent())
			const failed = new Promise(resolve => client.once('error', resolve))
			client.connect()
			await failed
		})

		it('connects without an agent on any version', async () => {
			process.versions.bun = '1.3.14'
			const client = makeClient()
			const failed = new Promise(resolve => client.once('error', resolve))
			client.connect()
			await failed
		})
	})
})
