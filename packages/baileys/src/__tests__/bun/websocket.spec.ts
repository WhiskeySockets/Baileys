import { describe, expect, it } from '@jest/globals'
import { createHash } from 'crypto'
import * as http from 'http'
import * as net from 'net'
import { DEFAULT_ORIGIN } from '../../Defaults'
import { WebSocketClient } from '../../Socket/Client'
import type { SocketConfig } from '../../Types'

/**
 * Bun replaces the `ws` package with its own implementation, so these checks only
 * mean something on real Bun. `pnpm test:bun` runs them; Jest does not.
 */
const startServer = async () => {
	const upgrades: { origin: string | undefined; from: string | undefined }[] = []
	const server = http.createServer()
	server.on('upgrade', (req, socket) => {
		upgrades.push({ origin: req.headers.origin, from: (socket as net.Socket).remoteAddress })
		socket.on('error', () => {})
		const accept = createHash('sha1')
			.update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
			.digest('base64')
		socket.write(
			`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
		)
	})
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
	return { upgrades, port: (server.address() as net.AddressInfo).port, stop: () => server.close() }
}

const open = async (url: string, config: Partial<SocketConfig>) => {
	const client = new WebSocketClient(new URL(url), { connectTimeoutMs: 2_000, ...config } as SocketConfig)
	try {
		await new Promise<void>((resolve, reject) => {
			client.once('open', () => resolve())
			client.once('error', reject)
			client.connect()
		})
	} finally {
		// the server never answers the close frame
		;(client as unknown as { socket: { terminate(): void } }).socket.terminate()
	}
}

describe('WebSocketClient on Bun', () => {
	it('sends the Origin header', async () => {
		const server = await startServer()
		try {
			await open(`ws://127.0.0.1:${server.port}/`, {})
			expect(server.upgrades).toEqual([{ origin: DEFAULT_ORIGIN, from: '127.0.0.1' }])
		} finally {
			server.stop()
		}
	})

	it('connects through an agent that opens its own connection, as proxy agents do', async () => {
		const server = await startServer()
		let connections = 0
		class ProxyLikeAgent extends http.Agent {
			createConnection() {
				connections++
				return net.connect(server.port, '127.0.0.1')
			}
		}

		try {
			// the host does not resolve, so a connection that skips the agent fails
			await open('ws://only-through-the-agent.invalid/', {
				agent: new ProxyLikeAgent() as unknown as SocketConfig['agent']
			})
			expect(connections).toBe(1)
			expect(server.upgrades).toHaveLength(1)
		} finally {
			server.stop()
		}
	})

	it('gives up when the server never answers the handshake', async () => {
		const server = net.createServer(socket => socket.on('error', () => {}))
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
		try {
			const { port } = server.address() as net.AddressInfo
			await expect(open(`ws://127.0.0.1:${port}/`, { connectTimeoutMs: 200 })).rejects.toThrow('handshake')
		} finally {
			server.close()
		}
	})
})
