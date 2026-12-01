import { jest } from '@jest/globals'
import type { AddressInfo } from 'net'
import P from 'pino'
import { WebSocketServer } from 'ws'
import { DEFAULT_CONNECTION_CONFIG } from '../../Defaults'
import makeWASocket from '../../Socket'
import type { UserFacingSocketConfig } from '../../Types'
import { makeSession } from '../TestUtils/session'

const logger = P({ level: 'silent' })

/** opens a socket against a local server that accepts the websocket and receives the client hello */
const openSocket = async (config: Partial<UserFacingSocketConfig>) => {
	const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
	await new Promise(resolve => server.once('listening', resolve))
	const clientHello = new Promise(resolve => server.once('connection', ws => ws.once('message', resolve)))

	const { state, clear } = await makeSession()
	const sock = makeWASocket({
		...config,
		auth: state,
		logger,
		// the socket leaves its pending handshake timer running after end(), keep it short
		connectTimeoutMs: 500,
		waWebSocketUrl: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`
	})

	await clientHello
	await sock.end(undefined)
	await new Promise(resolve => server.close(resolve))
	await clear()
}

describe('connection version', () => {
	let fetchSpy: jest.SpiedFunction<typeof fetch>

	beforeEach(() => {
		fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('"client_revision":1056616254'))
	})

	afterEach(() => {
		fetchSpy.mockRestore()
	})

	it('asks web.whatsapp.com for the live revision when no version is configured', async () => {
		await openSocket({})

		expect(fetchSpy.mock.calls.map(([url]) => String(url))).toEqual(['https://web.whatsapp.com/sw.js'])
	})

	it('connects with an explicitly configured version without fetching', async () => {
		await openSocket({ ...DEFAULT_CONNECTION_CONFIG, version: [2, 3000, 1] })

		expect(fetchSpy).not.toHaveBeenCalled()
	})
})
