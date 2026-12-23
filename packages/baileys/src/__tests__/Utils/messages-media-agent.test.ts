import { jest } from '@jest/globals'
import { randomBytes } from 'crypto'
import { promises as fs } from 'fs'
import * as http from 'http'
import { Agent as HttpsAgent } from 'https'
import type { AddressInfo } from 'net'
import * as net from 'net'
import P from 'pino'
import makeWASocket, { DEFAULT_CONNECTION_CONFIG, downloadMediaMessage } from '../../index'
import type { WAMessage } from '../../Types'
import { initAuthCreds } from '../../Utils/auth-utils'
import {
	downloadContentFromMessage,
	downloadEncryptedContent,
	encryptedStream,
	getHttpStream,
	getMediaKeys,
	toBuffer
} from '../../Utils/messages-media'
import { pretendRuntime } from '../TestUtils/runtime'

const DIRECT_PATH = '/v/t62.15575-24/123_456_n.enc?ccb=11-4&oh=abc&oe=def&_nc_sid=5e03e0'

const makeImageMessage = (): WAMessage => ({
	key: { remoteJid: '15550000001@s.whatsapp.net', fromMe: false, id: 'MSG-AGENT-1' },
	message: {
		imageMessage: {
			url: `https://mmg.whatsapp.net${DIRECT_PATH}`,
			directPath: DIRECT_PATH,
			mediaKey: randomBytes(32),
			mimetype: 'image/jpeg'
		}
	}
})

/** Creates a Node https.Agent whose lookup intercepts connections before any network I/O. */
const makeInterceptingHttpsAgent = (label = 'routed through node agent') => {
	const lookedUp: string[] = []
	const agent = new HttpsAgent({
		lookup: (hostname, _options, callback) => {
			lookedUp.push(hostname)
			callback(new Error(label), '', 4)
		}
	})
	return { agent, lookedUp }
}

const makeTestSocket = (overrides: Partial<Parameters<typeof makeWASocket>[0]> = {}) =>
	makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		autoConnect: false,
		logger: P({ level: 'silent' }),
		auth: {
			creds: initAuthCreds(),
			keys: {
				get: async () => ({}),
				set: async () => {}
			}
		},
		...overrides
	})

describe('getHttpStream with Node http/https Agent', () => {
	// asserts what Node's fetch is given; http-request.test.ts covers dispatchers on Bun
	pretendRuntime(undefined)

	let server: http.Server
	let baseUrl: string
	const plaintext = randomBytes(512)
	let mediaKey: Uint8Array
	let encryptedBody: Buffer
	const receivedHeaders: Array<{ url: string; headers: http.IncomingHttpHeaders }> = []

	beforeAll(async () => {
		const enc = await encryptedStream(plaintext, 'image')
		mediaKey = enc.mediaKey
		encryptedBody = await fs.readFile(enc.encFilePath)
		await fs.unlink(enc.encFilePath)

		server = http.createServer((req, res) => {
			receivedHeaders.push({ url: req.url || '', headers: req.headers })

			if (req.url === '/ok') {
				res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
				res.end(Buffer.from('proxied-media-bytes'))
				return
			}

			if (req.url === '/encrypted') {
				res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
				res.end(encryptedBody)
				return
			}

			if (req.url === '/redirect-same-origin') {
				res.writeHead(302, { Location: '/ok' })
				res.end()
				return
			}

			if (req.url === '/redirect-other-origin') {
				const port = (server.address() as AddressInfo).port
				res.writeHead(302, { Location: `http://localhost:${port}/ok` })
				res.end()
				return
			}

			if (req.url === '/redirect-aba') {
				const port = (server.address() as AddressInfo).port
				res.writeHead(302, { Location: `http://localhost:${port}/redirect-back` })
				res.end()
				return
			}

			if (req.url === '/redirect-back') {
				const port = (server.address() as AddressInfo).port
				res.writeHead(302, { Location: `http://127.0.0.1:${port}/ok` })
				res.end()
				return
			}

			if (req.url === '/redirect-blocked') {
				res.writeHead(302, { Location: 'https://attacker.example/x' })
				res.end()
				return
			}

			if (req.url === '/redirect-loop') {
				res.writeHead(302, { Location: '/redirect-loop' })
				res.end()
				return
			}

			if (req.url === '/not-modified') {
				res.writeHead(304, { Location: '/ok' })
				res.end()
				return
			}

			if (req.url === '/reset-content') {
				res.writeHead(205, { 'Content-Length': '7' })
				res.end(Buffer.from('PAYLOAD'))
				return
			}

			if (req.url === '/gone') {
				res.writeHead(410)
				res.end()
				return
			}

			if (req.url === '/drop-mid-stream') {
				res.writeHead(200, { 'Content-Length': '100' })
				res.write(Buffer.from('partial'), () => {
					res.socket?.destroy()
				})
				return
			}

			res.writeHead(404)
			res.end()
		})

		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
		const { port } = server.address() as AddressInfo
		baseUrl = `http://127.0.0.1:${port}`
	})

	afterAll(async () => {
		await new Promise<void>(resolve => server.close(() => resolve()))
	})

	beforeEach(() => {
		receivedHeaders.length = 0
	})

	it('routes requests through a Node http.Agent instead of native fetch', async () => {
		const fetchSpy = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('should not call fetch'))
		const agent = new http.Agent()
		const createConnSpy = jest.spyOn(agent, 'createConnection')

		try {
			const stream = await getHttpStream(`${baseUrl}/ok`, { agent: agent as unknown as HttpsAgent })
			const body = await toBuffer(stream)
			expect(body.toString()).toBe('proxied-media-bytes')
			expect(createConnSpy).toHaveBeenCalledTimes(1)
			expect(fetchSpy).not.toHaveBeenCalled()
		} finally {
			agent.destroy()
			fetchSpy.mockRestore()
		}
	})

	it('follows allowed redirects and strips credentials across origins', async () => {
		const agent = new http.Agent()
		try {
			const stream = await getHttpStream(`${baseUrl}/redirect-other-origin`, {
				agent: agent as unknown as HttpsAgent,
				headers: {
					authorization: 'Bearer secret',
					cookie: 'sid=1',
					'proxy-authorization': 'Basic abc',
					'x-keep': 'yes'
				},
				isAllowedRedirect: next => next.pathname === '/ok'
			})
			const body = await toBuffer(stream)
			expect(body.toString()).toBe('proxied-media-bytes')
			expect(receivedHeaders).toHaveLength(2)
			expect(receivedHeaders[0]!.headers.authorization).toBe('Bearer secret')
			expect(receivedHeaders[1]!.headers.authorization).toBeUndefined()
			expect(receivedHeaders[1]!.headers.cookie).toBeUndefined()
			expect(receivedHeaders[1]!.headers['proxy-authorization']).toBeUndefined()
			expect(receivedHeaders[1]!.headers['x-keep']).toBe('yes')
		} finally {
			agent.destroy()
		}
	})

	it('does not restore credentials when a download chain returns to the first origin', async () => {
		const headers = { authorization: 'Bearer secret', cookie: 'sid=1', 'x-keep': 'yes' }
		const agent = new http.Agent()
		try {
			const stream = await getHttpStream(`${baseUrl}/redirect-aba`, {
				agent: agent as unknown as HttpsAgent,
				headers,
				isAllowedRedirect: () => true
			})
			await toBuffer(stream)
			expect(receivedHeaders.map(entry => entry.headers.authorization)).toEqual(['Bearer secret', undefined, undefined])
			expect(receivedHeaders.map(entry => entry.headers.cookie)).toEqual(['sid=1', undefined, undefined])
		} finally {
			agent.destroy()
		}

		receivedHeaders.length = 0
		const stream = await getHttpStream(`${baseUrl}/redirect-aba`, { headers, isAllowedRedirect: () => true })
		await toBuffer(stream)
		expect(receivedHeaders.map(entry => entry.headers.authorization)).toEqual(['Bearer secret', undefined, undefined])
		expect(receivedHeaders.map(entry => entry.headers.cookie)).toEqual(['sid=1', undefined, undefined])
	})

	it('refuses disallowed redirects and excessive redirect loops', async () => {
		const agent = new http.Agent()
		try {
			await expect(
				getHttpStream(`${baseUrl}/redirect-blocked`, {
					agent: agent as unknown as HttpsAgent,
					isAllowedRedirect: () => false
				})
			).rejects.toThrow('Media redirect is not allowed')

			await expect(
				getHttpStream(`${baseUrl}/redirect-loop`, {
					agent: agent as unknown as HttpsAgent,
					isAllowedRedirect: () => true
				})
			).rejects.toThrow('Media redirect is not allowed')
		} finally {
			agent.destroy()
		}
	})

	it('throws a Boom with the HTTP status code on non-2xx responses (including 304 and 410)', async () => {
		const agent = new http.Agent()
		try {
			await expect(getHttpStream(`${baseUrl}/gone`, { agent: agent as unknown as HttpsAgent })).rejects.toMatchObject({
				output: { statusCode: 410 }
			})

			await expect(
				getHttpStream(`${baseUrl}/not-modified`, {
					agent: agent as unknown as HttpsAgent,
					isAllowedRedirect: () => true
				})
			).rejects.toMatchObject({ output: { statusCode: 502 }, data: { status: 304 } })
		} finally {
			agent.destroy()
		}
	})

	it('propagates a mid-stream connection drop on the returned stream', async () => {
		const agent = new http.Agent()
		try {
			const stream = await getHttpStream(`${baseUrl}/drop-mid-stream`, {
				agent: agent as unknown as HttpsAgent
			})
			await expect(toBuffer(stream)).rejects.toThrow()
		} finally {
			agent.destroy()
		}
	})

	it('decrypts and verifies MAC end-to-end when downloadEncryptedContent uses a Node Agent', async () => {
		const fetchSpy = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('should not call fetch'))
		const agent = new http.Agent()
		const createConnSpy = jest.spyOn(agent, 'createConnection')

		try {
			const keys = await getMediaKeys(mediaKey, 'image')
			const stream = await downloadEncryptedContent(`${baseUrl}/encrypted`, keys, {
				agent: agent as unknown as HttpsAgent
			})
			const decrypted = await toBuffer(stream)
			expect(decrypted).toEqual(plaintext)
			expect(createConnSpy).toHaveBeenCalledTimes(1)
			expect(fetchSpy).not.toHaveBeenCalled()
		} finally {
			agent.destroy()
			fetchSpy.mockRestore()
		}
	})

	it('forwards an undici-style dispatcher passed as agent to fetch', async () => {
		const dispatcher = {
			dispatch: jest.fn(() => true),
			close: jest.fn(async () => {}),
			destroy: jest.fn(async () => {})
		}
		const fetchSpy = jest
			.spyOn(globalThis, 'fetch')
			.mockResolvedValueOnce(new Response(new Uint8Array(Buffer.from('dispatched-bytes'))))

		try {
			const stream = await getHttpStream(`${baseUrl}/ok`, {
				agent: dispatcher as unknown as HttpsAgent
			})
			const body = await toBuffer(stream)
			expect(body.toString()).toBe('dispatched-bytes')
			expect(fetchSpy).toHaveBeenCalledTimes(1)
			expect(fetchSpy.mock.calls[0]?.[1]?.dispatcher).toBe(dispatcher)
		} finally {
			fetchSpy.mockRestore()
		}
	})
	it('returns an empty stream for a Node-agent 205 carrying a body', async () => {
		const agent = new http.Agent()
		const stream = await getHttpStream(`${baseUrl}/reset-content`, { agent: agent as unknown as HttpsAgent })
		expect((await toBuffer(stream)).length).toBe(0)
		await expect(
			getHttpStream(`${baseUrl}/reset-content`, { agent: agent as unknown as HttpsAgent, requirePartial: true })
		).rejects.toMatchObject({ output: { statusCode: 502 } })
	})
	it('refuses a Node-agent download status that is not an integer', async () => {
		class NanAgent extends http.Agent {
			addRequest(req: http.ClientRequest) {
				const message = new http.IncomingMessage(new net.Socket())
				message.statusCode = Number.NaN
				message.headers = {}
				queueMicrotask(() => {
					req.emit('response', message)
					message.push('bytes')
					message.push(null)
				})
			}
		}

		await expect(
			getHttpStream('http://one.example.com/media', { agent: new NanAgent() as unknown as HttpsAgent })
		).rejects.toMatchObject({ output: { statusCode: 502 }, data: { status: 502 } })
	})
})

describe('media downloads with socket fetchAgent and options', () => {
	// asserts what Node's fetch is given; http-request.test.ts covers dispatchers on Bun
	pretendRuntime(undefined)

	it('routes downloadContentFromMessage and downloadMediaMessage through options.agent', async () => {
		const fetchSpy = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('should not call fetch'))
		const { agent, lookedUp } = makeInterceptingHttpsAgent()

		try {
			await expect(
				downloadContentFromMessage({ mediaKey: randomBytes(32), directPath: DIRECT_PATH }, 'image', { agent })
			).rejects.toThrow('Request failed')
			expect(lookedUp).toEqual(['mmg.whatsapp.net'])
			expect(fetchSpy).not.toHaveBeenCalled()

			lookedUp.length = 0
			await expect(downloadMediaMessage(makeImageMessage(), 'buffer', { agent })).rejects.toThrow('Request failed')
			expect(lookedUp).toEqual(['mmg.whatsapp.net'])
			expect(fetchSpy).not.toHaveBeenCalled()
		} finally {
			agent.destroy()
			fetchSpy.mockRestore()
		}
	})

	it('sock.downloadMediaMessage and sock.downloadContentFromMessage honor config.fetchAgent', async () => {
		const fetchSpy = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('should not call fetch'))
		const { agent, lookedUp } = makeInterceptingHttpsAgent('socket fetchAgent used')
		const sock = makeTestSocket({ fetchAgent: agent })

		try {
			await expect(sock.downloadMediaMessage(makeImageMessage(), 'buffer', {})).rejects.toThrow('Request failed')
			expect(lookedUp).toEqual(['mmg.whatsapp.net'])
			expect(fetchSpy).not.toHaveBeenCalled()

			lookedUp.length = 0
			await expect(
				sock.downloadContentFromMessage({ mediaKey: randomBytes(32), directPath: DIRECT_PATH }, 'image')
			).rejects.toThrow('Request failed')
			expect(lookedUp).toEqual(['mmg.whatsapp.net'])
			expect(fetchSpy).not.toHaveBeenCalled()
		} finally {
			await sock.destroy()
			agent.destroy()
			fetchSpy.mockRestore()
		}
	})

	it('sock.downloadMediaMessage forwards config.options.dispatcher and lets per-call options override it', async () => {
		const socketDispatcher = { dispatch: jest.fn(() => true) }
		const callDispatcher = { dispatch: jest.fn(() => true) }
		const fetchSpy = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('stop'))
		const sock = makeTestSocket({ options: { dispatcher: socketDispatcher } })

		try {
			await expect(sock.downloadMediaMessage(makeImageMessage(), 'buffer', {})).rejects.toThrow('stop')
			expect(fetchSpy.mock.calls[0]?.[1]?.dispatcher).toBe(socketDispatcher)

			await expect(
				sock.downloadMediaMessage(makeImageMessage(), 'buffer', { options: { dispatcher: callDispatcher } })
			).rejects.toThrow('stop')
			expect(fetchSpy.mock.calls[1]?.[1]?.dispatcher).toBe(callDispatcher)
		} finally {
			await sock.destroy()
			fetchSpy.mockRestore()
		}
	})

	it('keeps socket nested defaults when per-call options omit fields, explicit undefined clears', async () => {
		const socketDispatcher = { dispatch: jest.fn(() => true) }
		const callDispatcher = { dispatch: jest.fn(() => true) }
		const socketSignal = new AbortController().signal
		const callSignal = new AbortController().signal
		const fetchSpy = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('stop'))
		const sock = makeTestSocket({
			options: { dispatcher: socketDispatcher, headers: { 'x-socket': '1' }, signal: socketSignal }
		})
		const { agent: socketAgent, lookedUp: socketLookedUp } = makeInterceptingHttpsAgent('socket agent')
		const { agent: callAgent, lookedUp: callLookedUp } = makeInterceptingHttpsAgent('call agent')
		const agentSock = makeTestSocket({ options: { agent: socketAgent } })

		try {
			await expect(sock.downloadMediaMessage(makeImageMessage(), 'buffer', { options: {} })).rejects.toThrow('stop')
			expect(fetchSpy.mock.calls[0]?.[1]?.dispatcher).toBe(socketDispatcher)
			expect(fetchSpy.mock.calls[0]?.[1]?.signal).toBe(socketSignal)
			expect(new Headers(fetchSpy.mock.calls[0]?.[1]?.headers).get('x-socket')).toBe('1')

			await expect(
				sock.downloadMediaMessage(makeImageMessage(), 'buffer', {
					options: { dispatcher: callDispatcher, headers: { 'x-call': '2' }, signal: callSignal }
				})
			).rejects.toThrow('stop')
			expect(fetchSpy.mock.calls[1]?.[1]?.dispatcher).toBe(callDispatcher)
			expect(fetchSpy.mock.calls[1]?.[1]?.signal).toBe(callSignal)
			expect(new Headers(fetchSpy.mock.calls[1]?.[1]?.headers).get('x-call')).toBe('2')

			await expect(
				sock.downloadMediaMessage(makeImageMessage(), 'buffer', {
					options: { dispatcher: undefined, headers: undefined, signal: undefined }
				})
			).rejects.toThrow('stop')
			expect(fetchSpy.mock.calls[2]?.[1]?.dispatcher).toBeUndefined()
			expect(new Headers(fetchSpy.mock.calls[2]?.[1]?.headers).get('x-socket')).toBeNull()
			expect(fetchSpy.mock.calls[2]?.[1]?.signal).toBeUndefined()

			await expect(agentSock.downloadMediaMessage(makeImageMessage(), 'buffer', { options: {} })).rejects.toThrow()
			expect(socketLookedUp).toHaveLength(1)
			await expect(
				agentSock.downloadMediaMessage(makeImageMessage(), 'buffer', { options: { agent: callAgent } as never })
			).rejects.toThrow()
			expect(callLookedUp).toHaveLength(1)
			await expect(
				agentSock.downloadMediaMessage(makeImageMessage(), 'buffer', { options: { agent: undefined } as never })
			).rejects.toThrow('stop')
		} finally {
			await sock.destroy()
			await agentSock.destroy()
			fetchSpy.mockRestore()
		}
	})

	it('lets a per-call agent override or clear config.fetchAgent on sock.downloadMediaMessage', async () => {
		const { agent: socketAgent, lookedUp: socketLookedUp } = makeInterceptingHttpsAgent('socket agent')
		const { agent: overrideAgent, lookedUp: overrideLookedUp } = makeInterceptingHttpsAgent('override agent')
		const fetchSpy = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('fell back to fetch'))
		const sock = makeTestSocket({ fetchAgent: socketAgent })

		try {
			await expect(sock.downloadMediaMessage(makeImageMessage(), 'buffer', { agent: overrideAgent })).rejects.toThrow(
				'Request failed'
			)
			expect(overrideLookedUp).toEqual(['mmg.whatsapp.net'])
			expect(socketLookedUp).toEqual([])
			expect(fetchSpy).not.toHaveBeenCalled()

			await expect(sock.downloadMediaMessage(makeImageMessage(), 'buffer', { agent: undefined })).rejects.toThrow(
				'fell back to fetch'
			)
			expect(socketLookedUp).toEqual([])
			expect(fetchSpy).toHaveBeenCalledTimes(1)
		} finally {
			await sock.destroy()
			socketAgent.destroy()
			overrideAgent.destroy()
			fetchSpy.mockRestore()
		}
	})
})
