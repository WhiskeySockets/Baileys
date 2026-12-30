import { jest } from '@jest/globals'
import * as Crypto from 'crypto'
import nodeFs, * as fs from 'fs'
import * as http from 'http'
import { Agent, globalAgent } from 'https'
import * as net from 'net'
import * as os from 'os'
import * as path from 'path'
import { Readable } from 'stream'
import { fileURLToPath } from 'url'
import type { MediaConnInfo, SocketConfig } from '../../Types'
import type { ILogger } from '../../Utils/logger'
import { alignScanLengthsToAesBlocks, createStreamingSidecar } from '../../Utils/media-sidecar'
import {
	encryptedStream,
	getMediaKeys,
	getWAUploadToServer,
	toBuffer,
	type UploadParams,
	uploadWithNodeHttp
} from '../../Utils/messages-media'
import { pretendRuntime, uploadThroughFetch } from '../TestUtils/runtime'

const createTempFile = async (content: string): Promise<string> => {
	const filePath = path.join(os.tmpdir(), `test-upload-${Date.now()}.txt`)
	await fs.promises.writeFile(filePath, content)
	return filePath
}

const cleanupTempFile = async (filePath: string): Promise<void> => {
	try {
		await fs.promises.unlink(filePath)
	} catch {}
}

const createLogger = (): ILogger => {
	const logger: ILogger = {
		level: 'silent',
		child: () => logger,
		trace: () => {},
		debug: () => {},
		info: () => {},
		warn: () => {},
		error: () => {}
	}
	return logger
}

describe('uploadWithNodeHttp', () => {
	let server: http.Server
	let serverPort: number
	let tempFilePath: string
	const testFileContent = 'Hello, this is test content for upload!'

	beforeAll(async () => {
		tempFilePath = await createTempFile(testFileContent)
	})

	afterAll(async () => {
		await cleanupTempFile(tempFilePath)
	})

	afterEach(() => {
		if (server) {
			server.close()
		}
	})

	const startServer = (handler: http.RequestListener): Promise<number> => {
		return new Promise(resolve => {
			server = http.createServer(handler)
			server.listen(0, () => {
				const address = server.address()
				if (address && typeof address === 'object') {
					serverPort = address.port
					resolve(serverPort)
				}
			})
		})
	}

	it('gives up on a host that goes silent when no timeout is passed', async () => {
		let bodyReceived!: () => void
		const received = new Promise<void>(resolve => (bodyReceived = resolve))
		await startServer(req => {
			// read the upload, then never answer
			req.resume()
			req.on('end', bodyReceived)
		})

		// records the upload socket, so the test can stand in for its idle timer
		const sockets: import('net').Socket[] = []
		const agent = new http.Agent()
		const createConnection = agent.createConnection.bind(agent)
		agent.createConnection = (...args: Parameters<typeof createConnection>) => {
			const socket = createConnection(...args) as import('net').Socket
			sockets.push(socket)
			return socket
		}

		const upload = uploadWithNodeHttp({
			url: `http://localhost:${serverPort}/upload`,
			filePath: tempFilePath,
			headers: { 'Content-Type': 'application/octet-stream' },
			agent: agent as unknown as Agent
		})
		// observe the result now so a rejection is never unhandled; the deadline starts later
		const settled = upload.then(
			() => 'resolved',
			(err: Error) => err.message
		)

		try {
			await received
			const [socket] = sockets
			expect(socket?.timeout).toBe(60_000)
			// the one second deadline covers only the timeout handling, not setup or body delivery
			const outcome = Promise.race([settled, new Promise(resolve => setTimeout(() => resolve('still waiting'), 1000))])
			socket!.emit('timeout')

			await expect(outcome).resolves.toBe('Upload timeout')
		} finally {
			// a stalled upload would otherwise keep the server open
			for (const socket of sockets) socket.destroy()
			agent.destroy()
		}
	})

	it('closes the file stream when a timeout abandons an upload before EOF', async () => {
		// large enough that the socket buffers fill and the file stream pauses before EOF
		const bigFilePath = path.join(os.tmpdir(), `test-upload-big-${Date.now()}.bin`)
		await fs.promises.writeFile(bigFilePath, Buffer.alloc(32 * 1024 * 1024))

		let requestArrived!: () => void
		const arrived = new Promise<void>(resolve => (requestArrived = resolve))
		await startServer(req => {
			// never read the body, so the upload stalls on backpressure
			req.pause()
			requestArrived()
		})

		let fileStreamDestroyed!: () => void
		const destroyed = new Promise<void>(resolve => (fileStreamDestroyed = resolve))
		const proto = fs.ReadStream.prototype
		const destroy = proto.destroy
		proto.destroy = function (this: fs.ReadStream, ...args: Parameters<fs.ReadStream['destroy']>) {
			if (this.path === bigFilePath) {
				fileStreamDestroyed()
			}

			return destroy.apply(this, args)
		}

		const sockets: import('net').Socket[] = []
		const agent = new http.Agent()
		const createConnection = agent.createConnection.bind(agent)
		agent.createConnection = (...args: Parameters<typeof createConnection>) => {
			const socket = createConnection(...args) as import('net').Socket
			sockets.push(socket)
			return socket
		}

		try {
			const upload = uploadWithNodeHttp({
				url: `http://localhost:${serverPort}/upload`,
				filePath: bigFilePath,
				headers: { 'Content-Type': 'application/octet-stream' },
				agent: agent as unknown as Agent
			})
			const settled = upload.then(
				() => 'resolved',
				(err: Error) => err.message
			)

			await arrived
			// let the pipe fill the socket buffers before the timeout fires
			await new Promise(resolve => setTimeout(resolve, 100))
			sockets[0]!.emit('timeout')

			await expect(settled).resolves.toBe('Upload timeout')
			const outcome = await Promise.race([
				destroyed.then(() => 'destroyed'),
				new Promise(resolve => setTimeout(() => resolve('still open'), 1000))
			])
			expect(outcome).toBe('destroyed')
		} finally {
			// drop the own property so the inherited destroy applies again
			delete (proto as Partial<fs.ReadStream>).destroy
			for (const socket of sockets) socket.destroy()
			agent.destroy()
			await cleanupTempFile(bigFilePath)
		}
	})

	it('should successfully upload a file and receive JSON response', async () => {
		const expectedResponse = { url: 'https://example.com/media/123', direct_path: '/media/123' }
		let receivedBody = ''

		await startServer((req, res) => {
			req.on('data', chunk => {
				receivedBody += chunk
			})
			req.on('end', () => {
				res.writeHead(200, { 'Content-Type': 'application/json' })
				res.end(JSON.stringify(expectedResponse))
			})
		})

		const params: UploadParams = {
			url: `http://localhost:${serverPort}/upload`,
			filePath: tempFilePath,
			headers: { 'Content-Type': 'application/octet-stream' }
		}

		const result = await uploadWithNodeHttp(params)

		expect(result).toEqual(expectedResponse)
		expect(receivedBody).toBe(testFileContent)
	})

	it('should follow a single redirect (302)', async () => {
		const expectedResponse = { url: 'https://example.com/media/456', direct_path: '/media/456' }
		let requestCount = 0

		await startServer((req, res) => {
			requestCount++
			if (req.url === '/upload') {
				res.writeHead(302, { Location: `http://localhost:${serverPort}/final` })
				res.end()
			} else if (req.url === '/final') {
				let body = ''
				req.on('data', chunk => (body += chunk))
				req.on('end', () => {
					res.writeHead(200, { 'Content-Type': 'application/json' })
					res.end(JSON.stringify(expectedResponse))
				})
			}
		})

		const params: UploadParams = {
			url: `http://localhost:${serverPort}/upload`,
			filePath: tempFilePath,
			headers: { 'Content-Type': 'application/octet-stream' }
		}

		const result = await uploadWithNodeHttp(params)

		expect(result).toEqual(expectedResponse)
		expect(requestCount).toBe(2)
	})

	it('should follow multiple redirects (301 -> 302 -> 200)', async () => {
		const expectedResponse = { url: 'https://example.com/media/789', direct_path: '/media/789' }
		let requestCount = 0

		await startServer((req, res) => {
			requestCount++
			if (req.url === '/upload') {
				res.writeHead(301, { Location: `http://localhost:${serverPort}/redirect1` })
				res.end()
			} else if (req.url === '/redirect1') {
				res.writeHead(302, { Location: `http://localhost:${serverPort}/redirect2` })
				res.end()
			} else if (req.url === '/redirect2') {
				res.writeHead(307, { Location: `http://localhost:${serverPort}/final` })
				res.end()
			} else if (req.url === '/final') {
				let body = ''
				req.on('data', chunk => (body += chunk))
				req.on('end', () => {
					res.writeHead(200, { 'Content-Type': 'application/json' })
					res.end(JSON.stringify(expectedResponse))
				})
			}
		})

		const params: UploadParams = {
			url: `http://localhost:${serverPort}/upload`,
			filePath: tempFilePath,
			headers: { 'Content-Type': 'application/octet-stream' }
		}

		const result = await uploadWithNodeHttp(params)

		expect(result).toEqual(expectedResponse)
		expect(requestCount).toBe(4)
	})

	it('should throw error on too many redirects (more than 5)', async () => {
		await startServer((req, res) => {
			const currentNum = parseInt(req.url?.replace('/redirect', '') || '0')
			res.writeHead(302, { Location: `http://localhost:${serverPort}/redirect${currentNum + 1}` })
			res.end()
		})

		const params: UploadParams = {
			url: `http://localhost:${serverPort}/redirect0`,
			filePath: tempFilePath,
			headers: { 'Content-Type': 'application/octet-stream' }
		}

		await expect(uploadWithNodeHttp(params)).rejects.toThrow('Too many redirects')
	})

	it('should return undefined for non-JSON response', async () => {
		await startServer((req, res) => {
			let body = ''
			req.on('data', chunk => (body += chunk))
			req.on('end', () => {
				res.writeHead(200, { 'Content-Type': 'text/html' })
				res.end('<html>Not JSON</html>')
			})
		})

		const params: UploadParams = {
			url: `http://localhost:${serverPort}/upload`,
			filePath: tempFilePath,
			headers: { 'Content-Type': 'application/octet-stream' }
		}

		const result = await uploadWithNodeHttp(params)

		expect(result).toBeUndefined()
	})

	it('should handle relative redirect URLs', async () => {
		const expectedResponse = { url: 'https://example.com/media/rel', direct_path: '/media/rel' }
		let requestCount = 0

		await startServer((req, res) => {
			requestCount++
			if (req.url === '/upload') {
				res.writeHead(302, { Location: '/final' })
				res.end()
			} else if (req.url === '/final') {
				let body = ''
				req.on('data', chunk => (body += chunk))
				req.on('end', () => {
					res.writeHead(200, { 'Content-Type': 'application/json' })
					res.end(JSON.stringify(expectedResponse))
				})
			}
		})

		const params: UploadParams = {
			url: `http://localhost:${serverPort}/upload`,
			filePath: tempFilePath,
			headers: { 'Content-Type': 'application/octet-stream' }
		}

		const result = await uploadWithNodeHttp(params)

		expect(result).toEqual(expectedResponse)
		expect(requestCount).toBe(2)
	})

	it('should preserve headers on redirect', async () => {
		const expectedResponse = { success: true }
		let capturedHeaders: http.IncomingHttpHeaders | undefined

		await startServer((req, res) => {
			if (req.url === '/upload') {
				res.writeHead(302, { Location: `http://localhost:${serverPort}/final` })
				res.end()
			} else if (req.url === '/final') {
				capturedHeaders = req.headers
				let body = ''
				req.on('data', chunk => (body += chunk))
				req.on('end', () => {
					res.writeHead(200, { 'Content-Type': 'application/json' })
					res.end(JSON.stringify(expectedResponse))
				})
			}
		})

		const customHeaders = {
			'Content-Type': 'application/octet-stream',
			'X-Custom-Header': 'test-value',
			Authorization: 'Bearer token123'
		}

		const params: UploadParams = {
			url: `http://localhost:${serverPort}/upload`,
			filePath: tempFilePath,
			headers: customHeaders
		}

		const result = await uploadWithNodeHttp(params)

		expect(result).toEqual(expectedResponse)
		expect(capturedHeaders?.['x-custom-header']).toBe('test-value')
		expect(capturedHeaders?.['authorization']).toBe('Bearer token123')
	})

	it('keeps credentials away from another origin a redirect leads to', async () => {
		let received: http.IncomingHttpHeaders | undefined
		const other = http.createServer((req, res) => {
			received = req.headers
			req.resume().on('end', () => res.end(JSON.stringify({ success: true })))
		})
		await new Promise<void>(resolve => other.listen(0, resolve))
		try {
			const { port } = other.address() as { port: number }
			await startServer((req, res) => {
				req.resume()
				res.writeHead(307, { Location: `http://localhost:${port}/final` })
				res.end()
			})

			await uploadWithNodeHttp({
				url: `http://localhost:${serverPort}/upload`,
				filePath: tempFilePath,
				headers: { 'X-Trace': 'trace-1', Authorization: 'secret', cookie: 'a=b', 'Proxy-Authorization': 'secret' }
			})

			expect(received?.['x-trace']).toBe('trace-1')
			for (const name of ['authorization', 'cookie', 'proxy-authorization']) {
				expect(received).not.toHaveProperty(name)
			}
		} finally {
			await new Promise(resolve => other.close(resolve))
		}
	})

	it('should re-stream file content on redirect', async () => {
		const expectedResponse = { success: true }
		let finalReceivedBody = ''

		await startServer((req, res) => {
			if (req.url === '/upload') {
				req.on('data', () => {})
				req.on('end', () => {
					res.writeHead(302, { Location: `http://localhost:${serverPort}/final` })
					res.end()
				})
			} else if (req.url === '/final') {
				req.on('data', chunk => {
					finalReceivedBody += chunk
				})
				req.on('end', () => {
					res.writeHead(200, { 'Content-Type': 'application/json' })
					res.end(JSON.stringify(expectedResponse))
				})
			}
		})

		const params: UploadParams = {
			url: `http://localhost:${serverPort}/upload`,
			filePath: tempFilePath,
			headers: { 'Content-Type': 'application/octet-stream' }
		}

		const result = await uploadWithNodeHttp(params)

		expect(result).toEqual(expectedResponse)
		expect(finalReceivedBody).toBe(testFileContent)
	})
})

describe('getWAUploadToServer', () => {
	let tempFilePath: string
	let originalFetch: typeof globalThis.fetch
	uploadThroughFetch()

	beforeAll(async () => {
		tempFilePath = await createTempFile('fetch upload content')
	})

	beforeEach(() => {
		originalFetch = globalThis.fetch
	})

	afterEach(() => {
		globalThis.fetch = originalFetch
	})

	afterAll(async () => {
		await cleanupTempFile(tempFilePath)
	})

	const mediaConn: MediaConnInfo = {
		auth: 'auth-token',
		ttl: 60,
		hosts: [{ hostname: 'upload.example.com', maxContentLengthBytes: 1024 }],
		fetchDate: new Date()
	}

	const makeUpload = (fetchAgent?: Agent, options: SocketConfig['options'] = {}) =>
		getWAUploadToServer(
			{
				customUploadHosts: [],
				fetchAgent,
				logger: createLogger(),
				options
			} as Partial<SocketConfig> as SocketConfig,
			async () => mediaConn
		)

	it('keeps using fetch when no agent is set', async () => {
		let fetchInit: RequestInit | undefined
		globalThis.fetch = (async (_input, init) => {
			fetchInit = init
			return new Response(JSON.stringify({ url: 'https://example.com/media', direct_path: '/media' }), {
				headers: { 'Content-Type': 'application/json' }
			})
		}) as typeof fetch

		await expect(makeUpload()(tempFilePath, { fileEncSha256B64: 'abc123', mediaType: 'image' })).resolves.toEqual({
			mediaUrl: 'https://example.com/media',
			directPath: '/media',
			meta_hmac: undefined,
			fbid: undefined,
			ts: undefined
		})
		expect(fetchInit).toBeDefined()
		expect((fetchInit as RequestInit & { dispatcher?: unknown }).dispatcher).toBeUndefined()
	})

	it.each(['fetchAgent', 'options.agent'])('uploads through a Node https Agent set as %s', async setting => {
		let fetchCalls = 0
		globalThis.fetch = (async () => {
			fetchCalls++
			return new Response('{}')
		}) as typeof fetch

		// the lookup only runs if the request actually goes through this agent
		const lookedUp: string[] = []
		const agent = new Agent({
			lookup: (hostname, _options, callback) => {
				lookedUp.push(hostname)
				callback(new Error('blocked by test agent'), '', 4)
			}
		})

		const upload = setting === 'fetchAgent' ? makeUpload(agent) : makeUpload(undefined, { agent })
		await expect(upload(tempFilePath, { fileEncSha256B64: 'abc123', mediaType: 'image' })).rejects.toThrow(
			'Media upload failed on all hosts'
		)
		expect(fetchCalls).toBe(0)
		expect(lookedUp).toEqual(['upload.example.com'])
	})

	it('preserves Headers instances in config.options.headers', async () => {
		let capturedHeaders: Record<string, string> | undefined
		globalThis.fetch = (async (_input, init) => {
			capturedHeaders = init?.headers as Record<string, string>
			return Response.json({ url: 'https://example.com/media', direct_path: '/media' })
		}) as typeof fetch

		const upload = getWAUploadToServer(
			{
				customUploadHosts: [],
				logger: createLogger(),
				options: {
					headers: new Headers({
						'X-Custom-Header': 'upload-val',
						origin: 'https://other.example',
						'content-type': 'text/plain'
					})
				}
			} as Partial<SocketConfig> as SocketConfig,
			async () => mediaConn
		)

		await upload(tempFilePath, { fileEncSha256B64: 'abc123', mediaType: 'image' })

		expect(capturedHeaders).toBeDefined()
		const normalized = new Headers(capturedHeaders)
		expect(normalized.get('x-custom-header')).toBe('upload-val')
		expect(normalized.get('origin')).toBe('https://web.whatsapp.com')
		expect(normalized.get('content-type')).toBe('application/octet-stream')
	})

	it('overrides lowercase origin and content-type headers without leaving duplicate keys', async () => {
		let capturedHeaders: Record<string, string> | undefined
		globalThis.fetch = (async (_input, init) => {
			capturedHeaders = init?.headers as Record<string, string>
			return Response.json({ url: 'https://example.com/media', direct_path: '/media' })
		}) as typeof fetch

		const upload = getWAUploadToServer(
			{
				customUploadHosts: [],
				logger: createLogger(),
				options: {
					headers: {
						origin: 'https://other.example',
						'content-type': 'text/plain',
						'X-Trace': 'trace-1'
					}
				}
			} as Partial<SocketConfig> as SocketConfig,
			async () => mediaConn
		)

		await upload(tempFilePath, { fileEncSha256B64: 'abc123', mediaType: 'image' })

		expect(capturedHeaders).toBeDefined()
		const keys = Object.keys(capturedHeaders!).map(k => k.toLowerCase())
		expect(keys.filter(k => k === 'origin')).toHaveLength(1)
		expect(keys.filter(k => k === 'content-type')).toHaveLength(1)
		const normalized = new Headers(capturedHeaders)
		expect(normalized.get('origin')).toBe('https://web.whatsapp.com')
		expect(normalized.get('content-type')).toBe('application/octet-stream')
		expect(normalized.get('x-trace')).toBe('trace-1')
	})

	describe('server-side thumbnails', () => {
		const mediaConn: MediaConnInfo = {
			auth: 'auth-token',
			ttl: 60,
			hosts: [{ hostname: 'upload.example.com', maxContentLengthBytes: 1024 }],
			fetchDate: new Date()
		}
		let requestedUrls: string[]

		const makeUpload = () =>
			getWAUploadToServer(
				{ customUploadHosts: [], logger: createLogger(), options: {} } as Partial<SocketConfig> as SocketConfig,
				async () => mediaConn
			)

		beforeEach(() => {
			requestedUrls = []
			globalThis.fetch = async (input: Parameters<typeof fetch>[0]) => {
				requestedUrls.push(String(input))
				return Response.json({
					direct_path: '/media',
					handle: 'upload-handle',
					thumbnail_info: { thumbnail_direct_path: '/thumb', thumbnail_sha256: 'dGh1bWI=' }
				})
			}
		})

		it.each(['image', 'video'] as const)('requests one for newsletter %s uploads', async mediaType => {
			const result = await makeUpload()(tempFilePath, { fileEncSha256B64: 'abc', mediaType, newsletter: true })

			expect(requestedUrls).toEqual([
				`https://upload.example.com/newsletter/newsletter-${mediaType}/abc?auth=auth-token&token=abc&server_thumb_gen=1`
			])
			expect(result).toMatchObject({ thumbnailDirectPath: '/thumb', thumbnailSha256: 'dGh1bWI=' })
		})

		it.each(['gif', 'ptv', 'audio', 'sticker'] as const)(
			'does not request one for newsletter %s uploads',
			async mediaType => {
				await makeUpload()(tempFilePath, { fileEncSha256B64: 'abc', mediaType, newsletter: true })

				expect(requestedUrls[0]).not.toContain('server_thumb_gen')
			}
		)

		it('does not request one for regular chat uploads', async () => {
			await makeUpload()(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' })

			expect(requestedUrls[0]).toBe('https://upload.example.com/mms/image/abc?auth=auth-token&token=abc')
		})

		it('uploads thumbnail-link to /mms/thumbnail-link', async () => {
			await makeUpload()(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'thumbnail-link' })

			expect(requestedUrls[0]).toBe('https://upload.example.com/mms/thumbnail-link/abc?auth=auth-token&token=abc')
		})

		it('adds a media_id to business cover photo uploads', async () => {
			await makeUpload()(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'biz-cover-photo' })

			expect(requestedUrls[0]).toMatch(
				/^https:\/\/upload\.example\.com\/pps\/biz-cover-photo\/abc\?auth=auth-token&token=abc&media_id=\d+$/
			)
		})

		it('accepts a biz-cover-photo receipt containing fbid, meta_hmac and ts without url or direct_path', async () => {
			globalThis.fetch = async (input: Parameters<typeof fetch>[0]) => {
				requestedUrls.push(String(input))
				return Response.json({ fbid: 123456, meta_hmac: 'hmac-token', ts: 1700000000 })
			}

			const result = await makeUpload()(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'biz-cover-photo' })

			expect(result).toEqual({
				mediaUrl: undefined,
				directPath: undefined,
				fbid: 123456,
				meta_hmac: 'hmac-token',
				ts: 1700000000
			})
		})

		it.each([
			['fbid', { meta_hmac: 'hmac-token', ts: 1700000000 }],
			['meta_hmac', { fbid: 123456, ts: 1700000000 }],
			['a non-empty meta_hmac', { fbid: 123456, meta_hmac: '', ts: 1700000000 }],
			['ts', { fbid: 123456, meta_hmac: 'hmac-token' }]
		])('rejects a biz-cover-photo receipt without %s', async (_, receipt) => {
			globalThis.fetch = async () => Response.json(receipt)

			await expect(
				makeUpload()(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'biz-cover-photo' })
			).rejects.toThrow('Media upload failed on all hosts')
		})
	})
})

describe.each([
	['Node', undefined],
	['Bun', '1.5.0']
])('getWAUploadToServer on %s', (_, bunVersion) => {
	pretendRuntime(bunVersion)

	const content = 'upload content'
	let tempFilePath: string
	let originalFetch: typeof globalThis.fetch

	beforeEach(async () => {
		tempFilePath = await createTempFile(content)
		originalFetch = globalThis.fetch
		globalThis.fetch = (async () => {
			throw new Error('must not upload with fetch')
		}) as typeof fetch
	})

	afterEach(async () => {
		globalThis.fetch = originalFetch
		await cleanupTempFile(tempFilePath)
	})

	const upload = (fetchAgent?: unknown, options: SocketConfig['options'] = {}) =>
		getWAUploadToServer(
			{
				customUploadHosts: [],
				fetchAgent,
				logger: createLogger(),
				options
			} as Partial<SocketConfig> as SocketConfig,
			async () => ({
				auth: 'auth-token',
				ttl: 60,
				hosts: [{ hostname: 'upload.example.com', maxContentLengthBytes: 1024 }],
				fetchDate: new Date()
			})
		)(tempFilePath, { fileEncSha256B64: 'abc', mediaType: 'image' })

	it('sends the file through node:https with its Content-Length', async () => {
		const received: { headers: http.IncomingHttpHeaders; body: string }[] = []
		const server = http.createServer((req, res) => {
			let body = ''
			req.on('data', chunk => (body += chunk))
			req.on('end', () => {
				received.push({ headers: req.headers, body })
				res.end(JSON.stringify({ direct_path: '/media' }))
			})
		})
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
		const agent = globalAgent as unknown as { createConnection: () => net.Socket }
		const { createConnection } = agent
		agent.createConnection = () => net.connect((server.address() as net.AddressInfo).port, '127.0.0.1')

		const OriginalHeaders = globalThis.Headers
		const constructed = jest.fn()
		globalThis.Headers = class extends OriginalHeaders {
			constructor(init?: HeadersInit) {
				super(init)
				constructed()
			}
		}

		try {
			await expect(upload()).resolves.toMatchObject({ directPath: '/media' })
			if (!bunVersion) expect(constructed).not.toHaveBeenCalled()
			expect(received).toHaveLength(1)
			expect(received[0]!.headers['content-type']).toBe('application/octet-stream')
			expect(received[0]!.headers.origin).toBe('https://web.whatsapp.com')
			expect(received[0]!.body).toBe(content)
			expect(received[0]!.headers['content-length']).toBe(content.length.toString())
			expect(received[0]!.headers['transfer-encoding']).toBeUndefined()
		} finally {
			globalThis.Headers = OriginalHeaders
			agent.createConnection = createConnection
			server.closeAllConnections()
			await new Promise(resolve => server.close(resolve))
		}
	})

	it('keeps supplied headers in the same order as Headers when passing them to a dispatcher', async () => {
		const names: string[] = []
		const dispatcher = {
			dispatch: () => true,
			request: async ({ headers, body }: { headers: Record<string, string>; body: Readable }) => {
				names.push(...Object.keys(headers))
				await toBuffer(body)
				return { statusCode: 200, headers: {}, body: Readable.from([Buffer.from('{"direct_path":"/media"}')]) }
			}
		}

		await upload(dispatcher, { headers: { 'X-Trace': 'id' } })
		expect(names).toEqual(['content-type', 'origin', 'x-trace', 'Content-Length'])
	})

	it('sends the file through an undici dispatcher, also after a redirect', async () => {
		const requests: { url: string; authorization?: string; length?: string; body: string; idleTimeout?: number }[] = []
		const dispatcher = {
			dispatch: () => true,
			request: async (options: {
				origin: string
				path: string
				headers: Record<string, string>
				body: Readable
				headersTimeout?: number
			}) => {
				expect(options.headers['content-length']).toBeUndefined()
				expect(options.headers.origin).toBe('https://web.whatsapp.com')
				requests.push({
					url: options.origin + options.path,
					authorization: options.headers.authorization,
					length: options.headers['Content-Length'],
					body: (await toBuffer(options.body)).toString(),
					idleTimeout: options.headersTimeout
				})
				return requests.length === 1
					? { statusCode: 307, headers: { location: 'https://other.example.com/next' }, body: Readable.from([]) }
					: { statusCode: 200, headers: {}, body: Readable.from([Buffer.from('{"direct_path":"/media"}')]) }
			}
		}

		const headers = { authorization: 'secret', 'Content-Length': '1', Origin: 'https://other.example.com' }
		await expect(upload(dispatcher, { headers })).resolves.toMatchObject({ directPath: '/media' })
		const file = { length: content.length.toString(), body: content, idleTimeout: 60_000 }
		expect(requests).toEqual([
			{ url: 'https://upload.example.com/mms/image/abc?auth=auth-token&token=abc', authorization: 'secret', ...file },
			{ url: 'https://other.example.com/next', authorization: undefined, ...file }
		])
	})

	if (bunVersion) {
		it("says why a ProxyAgent from Bun's undici cannot be used", async () => {
			class ProxyAgent {}
			await expect(upload(new ProxyAgent())).rejects.toThrow('skip your proxy')
		})
	}
})

/** the sidecar as a player checks it: a MAC for each 64 KiB, which also covers the next 16 bytes */
const sidecarOf = (macKey: Uint8Array, iv: Uint8Array, encrypted: Buffer) => {
	const data = Buffer.concat([iv, encrypted])
	const entries: Buffer[] = []
	for (let start = 0; start + 16 < data.length; start += 65536) {
		const part = data.subarray(start, start + 65536 + 16)
		entries.push(Crypto.createHmac('sha256', macKey).update(part).digest().subarray(0, 10))
	}

	return Buffer.concat(entries)
}

describe('createStreamingSidecar', () => {
	const macKey = Crypto.randomBytes(32)
	const iv = Crypto.randomBytes(16)

	it.each([16, 65520, 65536, 65552, 131072, 300_000])('is the same however %i bytes are split', length => {
		const encrypted = Crypto.randomBytes(length)
		const expected = sidecarOf(macKey, iv, encrypted)
		for (const size of [7, 16, 4096, 65535, 65536, 65552, length]) {
			const sidecar = createStreamingSidecar(macKey, iv)
			for (let i = 0; i < length; i += size) sidecar.update(encrypted.subarray(i, i + size))
			expect(sidecar.finalize()).toEqual(expected)
		}
	})
})

describe('encryptedStream', () => {
	it('gives other work a turn between the slices of a large Buffer', async () => {
		let time = 0
		const now = jest.spyOn(performance, 'now').mockImplementation(() => (time += 5))
		const turns = jest.spyOn(globalThis, 'setImmediate')
		try {
			const { encFilePath } = await encryptedStream(Buffer.alloc(3 * 1024 * 1024), 'document')
			await fs.promises.unlink(encFilePath)
			expect(turns).toHaveBeenCalledTimes(2)
		} finally {
			now.mockRestore()
			turns.mockRestore()
		}
	})

	it('sends a large Buffer as it was, even if the app uses it again before the end', async () => {
		const media = Crypto.randomBytes(4 * 1024 * 1024)
		const sent = Buffer.from(media)
		let time = 0
		const now = jest.spyOn(performance, 'now').mockImplementation(() => (time += 5))
		const { setImmediate } = globalThis
		const turns = jest.spyOn(globalThis, 'setImmediate').mockImplementation(((next: () => void) => {
			media.fill(0)
			return setImmediate(next)
		}) as typeof setImmediate)
		try {
			const { encFilePath, fileSha256 } = await encryptedStream(media, 'document')
			await fs.promises.unlink(encFilePath)
			expect(turns).toHaveBeenCalled()
			expect(fileSha256).toEqual(Crypto.createHash('sha256').update(sent).digest())
		} finally {
			now.mockRestore()
			turns.mockRestore()
		}
	})

	it('encrypts a large Buffer in slices', async () => {
		const media = Crypto.randomBytes(12 * 1024 * 1024 + 5)
		const cipher = Crypto.createCipheriv('aes-256-cbc', Buffer.alloc(32), Buffer.alloc(16))
		const update = jest.spyOn(Object.getPrototypeOf(cipher) as Crypto.Cipher, 'update')
		let sizes: number[]
		let result: Awaited<ReturnType<typeof encryptedStream>>
		try {
			result = await encryptedStream(media, 'video', { saveOriginalFileIfRequired: true })
			sizes = update.mock.calls.map(([data]) => (data as unknown as Buffer).length)
		} finally {
			update.mockRestore()
		}

		try {
			expect(Math.max(...sizes)).toBeLessThanOrEqual(1024 * 1024)
			expect(sizes.reduce((sum, size) => sum + size, 0)).toBe(media.length)

			const { cipherKey, iv, macKey } = await getMediaKeys(result.mediaKey, 'video')
			const file = await fs.promises.readFile(result.encFilePath)
			const encrypted = file.subarray(0, -10)
			const decipher = Crypto.createDecipheriv('aes-256-cbc', cipherKey, iv)
			expect(Buffer.concat([decipher.update(encrypted), decipher.final()]).equals(media)).toBe(true)
			expect(await fs.promises.readFile(result.originalFilePath!).then(original => original.equals(media))).toBe(true)
			expect(result.fileLength).toBe(media.length)
			expect(result.fileSha256).toEqual(Crypto.createHash('sha256').update(media).digest())
			expect(result.fileEncSha256).toEqual(Crypto.createHash('sha256').update(file).digest())
			expect(file.subarray(-10)).toEqual(
				Crypto.createHmac('sha256', macKey!).update(iv).update(encrypted).digest().subarray(0, 10)
			)
			expect(Buffer.from(result.streamingSidecar!)).toEqual(sidecarOf(macKey!, iv, file))
		} finally {
			await fs.promises.unlink(result.encFilePath)
			await fs.promises.unlink(result.originalFilePath!)
		}
	})

	const cleanupFiles = async (files: (string | undefined)[]) => {
		for (const file of files) {
			if (file) {
				try {
					await fs.promises.unlink(file)
				} catch {}
			}
		}
	}

	it('should encrypt a buffer and return valid result without hanging', async () => {
		const testData = Buffer.from('Hello, this is test content for encryption!')

		const result = await encryptedStream(testData, 'image')

		expect(result).toBeDefined()
		expect(result.mediaKey).toBeDefined()
		expect(result.mediaKey.length).toBe(32)
		expect(result.encFilePath).toBeDefined()
		expect(result.fileSha256).toBeDefined()
		expect(result.fileEncSha256).toBeDefined()
		expect(result.mac).toBeDefined()
		expect(result.mac.length).toBe(10)
		expect(result.fileLength).toBe(testData.length)

		const encFileExists = await fs.promises
			.access(result.encFilePath)
			.then(() => true)
			.catch(() => false)
		expect(encFileExists).toBe(true)

		await cleanupFiles([result.encFilePath, result.originalFilePath])
	})

	it('should encrypt a stream and complete without race condition', async () => {
		const chunks = ['chunk1', 'chunk2', 'chunk3', 'chunk4', 'chunk5']
		const testStream = Readable.from(chunks.map(c => Buffer.from(c)))

		const result = await encryptedStream({ stream: testStream }, 'document')

		expect(result).toBeDefined()
		expect(result.mediaKey).toBeDefined()
		expect(result.encFilePath).toBeDefined()
		expect(result.fileLength).toBe(chunks.join('').length)

		await cleanupFiles([result.encFilePath, result.originalFilePath])
	})

	it('removes the original after a failed stream, even when the encrypted file cannot be removed', async () => {
		const removed: string[] = []
		const remove = fs.promises.unlink
		const unlink = jest.spyOn(fs.promises, 'unlink').mockImplementation(async file => {
			await remove(file)
			if (String(file).endsWith('-enc')) {
				throw new Error('cannot remove')
			}

			removed.push(String(file))
		})
		try {
			const failing = Readable.from(
				(async function* () {
					yield Buffer.from('some audio')
					throw new Error('connection lost')
				})()
			)
			await expect(encryptedStream({ stream: failing }, 'audio', { saveOriginalFileIfRequired: true })).rejects.toThrow(
				'connection lost'
			)
			expect(removed).toEqual([expect.stringMatching(/-original$/)])
		} finally {
			unlink.mockRestore()
		}
	})

	it('rejects and cleans up when a file write fails while the source is stalled', async () => {
		const fail = ((...args: unknown[]) => {
			const callback = args.at(-1) as (error: Error) => void
			setImmediate(() => callback(new Error('no space left')))
		}) as never
		// chunks queued while the file opens go through writev
		const spies = [
			jest.spyOn(nodeFs, 'write').mockImplementation(fail),
			jest.spyOn(nodeFs, 'writev').mockImplementation(fail)
		]
		const unlink = jest.spyOn(nodeFs.promises, 'unlink')
		let resume!: () => void
		const stalled = new Promise<void>(resolve => {
			resume = resolve
		})
		try {
			const source = Readable.from(
				(async function* () {
					yield Buffer.from('audio that fills a block')
					await stalled
				})()
			)
			await expect(encryptedStream({ stream: source }, 'audio', { saveOriginalFileIfRequired: true })).rejects.toThrow(
				'no space left'
			)
			expect(unlink).toHaveBeenCalledTimes(2)
		} finally {
			resume()
			unlink.mockRestore()
			spies.forEach(spy => spy.mockRestore())
		}
	})

	it('should save original file when saveOriginalFileIfRequired is true', async () => {
		const testData = Buffer.from('Original file content to save')

		const result = await encryptedStream(testData, 'audio', {
			saveOriginalFileIfRequired: true
		})

		expect(result).toBeDefined()
		expect(result.originalFilePath).toBeDefined()

		const originalContent = await fs.promises.readFile(result.originalFilePath!)
		expect(originalContent.toString()).toBe(testData.toString())

		await cleanupFiles([result.encFilePath, result.originalFilePath])
	})

	it('should complete encryption for various media types', async () => {
		const mediaTypes = ['image', 'video', 'audio', 'document', 'sticker'] as const
		const testData = Buffer.from('Test data for different media types')

		for (const mediaType of mediaTypes) {
			const result = await encryptedStream(testData, mediaType)

			expect(result).toBeDefined()
			expect(result.mediaKey).toBeDefined()
			expect(result.encFilePath).toBeDefined()

			await cleanupFiles([result.encFilePath, result.originalFilePath])
		}
	})

	it('should handle empty buffer without hanging', async () => {
		const emptyData = Buffer.from('')

		const result = await encryptedStream(emptyData, 'image')

		expect(result).toBeDefined()
		expect(result.fileLength).toBe(0)
		expect(result.encFilePath).toBeDefined()

		await cleanupFiles([result.encFilePath, result.originalFilePath])
	})

	it('should handle small content that finishes quickly', async () => {
		const smallData = Buffer.from('x')

		const result = await encryptedStream(smallData, 'image')

		expect(result).toBeDefined()
		expect(result.fileLength).toBe(1)

		await cleanupFiles([result.encFilePath, result.originalFilePath])
	})

	it('should complete multiple concurrent encryptions without deadlock', async () => {
		const testData = Buffer.from('Concurrent encryption test')

		const promises = Array.from({ length: 5 }, () => encryptedStream(testData, 'image'))

		const results = await Promise.all(promises)

		expect(results.length).toBe(5)
		for (const result of results) {
			expect(result).toBeDefined()
			expect(result.mediaKey).toBeDefined()
			await cleanupFiles([result.encFilePath, result.originalFilePath])
		}
	})
	const sidecarMediaKey = Buffer.alloc(32, 7)

	const expectedSidecar = async (encFilePath: string, mediaType: 'video' | 'audio') => {
		const { iv, macKey } = await getMediaKeys(sidecarMediaKey, mediaType)
		const encrypted = await fs.promises.readFile(encFilePath)
		const data = Buffer.concat([iv!, encrypted])
		const hashes: Buffer[] = []
		for (let offset = 0; offset + 16 < data.length; offset += 65536) {
			hashes.push(
				Crypto.createHmac('sha256', macKey!)
					.update(data.subarray(offset, offset + 65536 + 16))
					.digest()
					.subarray(0, 10)
			)
		}

		return Buffer.concat(hashes)
	}

	it.each([0, 100, 65520, 65536, 200000])(
		'computes the streaming sidecar of a %i byte video from the encrypted bytes',
		async size => {
			const result = await encryptedStream(Buffer.alloc(size, 3), 'video', { mediaKey: sidecarMediaKey })
			try {
				expect(result.streamingSidecar).toEqual(await expectedSidecar(result.encFilePath, 'video'))
			} finally {
				await cleanupFiles([result.encFilePath, result.originalFilePath])
			}
		}
	)

	it('computes the streaming sidecar for audio', async () => {
		const result = await encryptedStream(Buffer.alloc(100, 3), 'audio', { mediaKey: sidecarMediaKey })
		try {
			expect(result.streamingSidecar).toEqual(await expectedSidecar(result.encFilePath, 'audio'))
		} finally {
			await cleanupFiles([result.encFilePath, result.originalFilePath])
		}
	})

	it('leaves the streaming sidecar unset for images', async () => {
		const result = await encryptedStream(Buffer.alloc(100, 3), 'image', { mediaKey: sidecarMediaKey })
		try {
			expect(result.streamingSidecar).toBeUndefined()
		} finally {
			await cleanupFiles([result.encFilePath, result.originalFilePath])
		}
	})

	describe('remote maxContentLength', () => {
		let server: http.Server
		let baseUrl: string

		beforeAll(async () => {
			server = http.createServer((req, res) => {
				const chunkSizes = (req.url ?? '/').slice(1).split(',').map(Number)
				res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
				let timer: ReturnType<typeof setTimeout> | undefined
				res.on('close', () => {
					if (timer) {
						clearTimeout(timer)
					}
				})
				const writeNext = (i: number) => {
					if (res.destroyed || res.writableEnded) {
						return
					}

					if (i >= chunkSizes.length) {
						res.end()
						return
					}

					res.write(Buffer.alloc(chunkSizes[i]!, 1))
					timer = setTimeout(() => writeNext(i + 1), 20)
				}

				writeNext(0)
			})
			await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
			const { port } = server.address() as { port: number }
			baseUrl = `http://127.0.0.1:${port}`
		})

		afterAll(async () => {
			server.closeAllConnections()
			await new Promise<void>(resolve => server.close(() => resolve()))
		})

		it('should accept a single-chunk response whose size equals maxContentLength', async () => {
			const result = await encryptedStream({ url: `${baseUrl}/100` }, 'document', {
				opts: { maxContentLength: 100 } as any
			})

			try {
				expect(result.fileLength).toBe(100)
			} finally {
				await cleanupFiles([result.encFilePath, result.originalFilePath])
			}
		})

		it('should accept a multi-chunk response within maxContentLength', async () => {
			// total (100) <= limit (100), but total + last chunk (150) > limit
			const result = await encryptedStream({ url: `${baseUrl}/50,50` }, 'document', {
				opts: { maxContentLength: 100 } as any
			})

			try {
				expect(result.fileLength).toBe(100)
			} finally {
				await cleanupFiles([result.encFilePath, result.originalFilePath])
			}
		})

		it('should reject a response whose total size exceeds maxContentLength', async () => {
			await expect(
				encryptedStream({ url: `${baseUrl}/50,51` }, 'document', {
					opts: { maxContentLength: 100 } as any
				})
			).rejects.toThrow('content length exceeded when encrypting "remote"')
		})
	})
})

describe('media sidecars', () => {
	const chunk = (type: string, payload: Buffer) => {
		const header = Buffer.alloc(8)
		header.write(type, 0, 'latin1')
		header.writeUInt32LE(payload.length, 4)
		return Buffer.concat([header, payload, payload.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)])
	}

	const animatedWebp = (frameSize = 100, iccpSize = 0) => {
		const vp8x = Buffer.alloc(10)
		vp8x[0] = 0x02
		const body = Buffer.concat([
			Buffer.from('WEBP', 'latin1'),
			chunk('VP8X', vp8x),
			...(iccpSize ? [chunk('ICCP', Buffer.alloc(iccpSize, 0x63))] : []),
			chunk('ANIM', Buffer.alloc(6)),
			chunk('ANMF', Buffer.alloc(frameSize, 0x61)),
			chunk('ANMF', Buffer.alloc(50, 0x62))
		])
		const riff = Buffer.alloc(8)
		riff.write('RIFF', 0, 'latin1')
		riff.writeUInt32LE(body.length, 4)
		return Buffer.concat([riff, body])
	}

	const segment = (marker: number, payload: Buffer) => {
		const header = Buffer.from([0xff, marker, 0, payload.length + 2])
		return Buffer.concat([header, payload])
	}

	// SOF2 declares three components; the DC scan covers all three and the
	// AC scans cover one component each, as progressive JPEG requires
	const frameHeader = Buffer.from([8, 0, 1, 0, 1, 3, 1, 0x11, 0, 2, 0x11, 1, 3, 0x11, 1])
	const scanHeader = Buffer.from([3, 1, 0, 2, 0x11, 3, 0x11, 0, 0, 0])
	const acScanHeader = (component: number, spectralStart: number, spectralEnd: number) =>
		Buffer.from([1, component, 0x11, spectralStart, spectralEnd, 0])

	const progressiveJpeg = () =>
		Buffer.concat([
			Buffer.from([0xff, 0xd8]),
			segment(0xc2, frameHeader),
			segment(0xda, scanHeader),
			Buffer.alloc(40, 0x11),
			segment(0xda, acScanHeader(1, 1, 5)),
			Buffer.alloc(40, 0x22),
			segment(0xda, acScanHeader(1, 6, 63)),
			Buffer.alloc(40, 0x33),
			Buffer.from([0xff, 0xd9])
		])

	it('computes a first-frame sidecar for an animated sticker', async () => {
		const result = await encryptedStream(animatedWebp(), 'sticker')
		expect(result.firstFrameLength).toBe(152)
		expect(result.firstFrameSidecar).toHaveLength(10)
		await cleanupTempFile(result.encFilePath)
	})

	it('computes a first-frame sidecar when an ICCP chunk precedes ANIM', async () => {
		const result = await encryptedStream(animatedWebp(100, 5), 'sticker')
		expect(result.firstFrameLength).toBe(166)
		expect(result.firstFrameSidecar).toHaveLength(10)
		await cleanupTempFile(result.encFilePath)
	})

	it('computes a first-frame sidecar when the header arrives split across chunks', async () => {
		const webp = animatedWebp()
		const mediaKey = Buffer.alloc(32, 0x2a)
		const whole = await encryptedStream(webp, 'sticker', { mediaKey })
		const split = await encryptedStream({ stream: Readable.from([webp.subarray(0, 5), webp.subarray(5)]) }, 'sticker', {
			mediaKey
		})
		expect(split.firstFrameLength).toBe(152)
		expect(split.firstFrameSidecar).toEqual(whole.firstFrameSidecar)
		await cleanupTempFile(whole.encFilePath)
		await cleanupTempFile(split.encFilePath)
	})

	it('matches a manually computed first-frame sidecar', async () => {
		const mediaKey = Buffer.alloc(32, 0x2a)
		const result = await encryptedStream(animatedWebp(), 'sticker', { mediaKey })
		const { iv, macKey } = await getMediaKeys(mediaKey, 'sticker')
		const encrypted = await fs.promises.readFile(result.encFilePath)
		const target = 16 + Math.ceil(152 / 16) * 16
		const expected = Crypto.createHmac('sha256', macKey!)
			.update(iv)
			.update(encrypted.subarray(0, target - 16))
			.digest()
			.subarray(0, 10)
		expect(result.firstFrameLength).toBe(152)
		expect(result.firstFrameSidecar).toEqual(expected)
		await cleanupTempFile(result.encFilePath)
	})

	it('gives a static sticker no first-frame sidecar', async () => {
		const webp = animatedWebp()
		webp[20] = 0
		const result = await encryptedStream(webp, 'sticker')
		expect(result.firstFrameSidecar).toBeUndefined()
		expect(result.firstFrameLength).toBeUndefined()
		await cleanupTempFile(result.encFilePath)
	})

	it('computes a scans sidecar for a progressive JPEG', async () => {
		const jpeg = progressiveJpeg()
		const result = await encryptedStream(jpeg, 'image')
		expect(result.scanLengths).toHaveLength(3)
		expect(result.scanLengths!.reduce((sum, length) => sum + length, 0)).toBe(jpeg.length - 2)
		expect(result.scansSidecar).toHaveLength(30)
		await cleanupTempFile(result.encFilePath)
	})

	it('matches a manually computed scans sidecar', async () => {
		const mediaKey = Buffer.alloc(32, 0x2a)
		const result = await encryptedStream(progressiveJpeg(), 'image', { mediaKey })
		const { iv, macKey } = await getMediaKeys(mediaKey, 'image')
		const encrypted = await fs.promises.readFile(result.encFilePath)
		const expectedScanLengths = [75, 50, 50]
		expect(result.scanLengths).toEqual(expectedScanLengths)
		const boundaries: number[] = []
		let alignedEnd = 0
		let offset = 0
		for (const length of expectedScanLengths.slice(0, -1)) {
			offset += length
			alignedEnd += Math.ceil((offset - alignedEnd) / 16) * 16
			boundaries.push(alignedEnd)
		}

		const entries: Buffer[] = []
		let previousBlock: Uint8Array = iv
		let start = 0
		for (const end of [...boundaries, encrypted.length]) {
			const segment = encrypted.subarray(start, end)
			entries.push(Crypto.createHmac('sha256', macKey!).update(previousBlock).update(segment).digest().subarray(0, 10))
			previousBlock = segment.subarray(segment.length - 16)
			start = end
		}

		expect(result.scansSidecar).toEqual(Buffer.concat(entries))
		await cleanupTempFile(result.encFilePath)
	})

	it('gives a baseline JPEG no scans sidecar', async () => {
		const jpeg = progressiveJpeg()
		jpeg[3] = 0xc0
		const result = await encryptedStream(jpeg, 'image')
		expect(result.scansSidecar).toBeUndefined()
		expect(result.scanLengths).toBeUndefined()
		await cleanupTempFile(result.encFilePath)
	})

	it('gives a truncated progressive JPEG no scans sidecar', async () => {
		const jpeg = progressiveJpeg().subarray(0, -2)
		const result = await encryptedStream(Buffer.from(jpeg), 'image')
		expect(result.scansSidecar).toBeUndefined()
		await cleanupTempFile(result.encFilePath)
	})

	it('gives a JPEG without SOI no scans sidecar', async () => {
		const jpeg = Buffer.from(progressiveJpeg().subarray(2))
		const result = await encryptedStream(jpeg, 'image')
		expect(result.scansSidecar).toBeUndefined()
		expect(result.scanLengths).toBeUndefined()
		await cleanupTempFile(result.encFilePath)
	})

	it('gives a JPEG with a second frame header no scans sidecar', async () => {
		const jpeg = progressiveJpeg()
		const twoFrames = Buffer.concat([jpeg.subarray(0, 21), segment(0xc0, frameHeader), jpeg.subarray(21)])
		const result = await encryptedStream(twoFrames, 'image')
		expect(result.scansSidecar).toBeUndefined()
		expect(result.scanLengths).toBeUndefined()
		await cleanupTempFile(result.encFilePath)
	})

	it('gives a PNG image no scans sidecar', async () => {
		const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(100)])
		const result = await encryptedStream(png, 'image')
		expect(result.scansSidecar).toBeUndefined()
		await cleanupTempFile(result.encFilePath)
	})

	it('computes a first-frame sidecar when a stream yields string chunks', async () => {
		const webp = animatedWebp()
		const mediaKey = Buffer.alloc(32, 0x2a)
		const whole = await encryptedStream(webp, 'sticker', { mediaKey })
		const streamed = await encryptedStream({ stream: Readable.from(['RIFF', webp.subarray(4)]) }, 'sticker', {
			mediaKey
		})
		expect(streamed.fileLength).toBe(webp.length)
		expect(streamed.firstFrameLength).toBe(152)
		expect(streamed.firstFrameSidecar).toEqual(whole.firstFrameSidecar)
		await cleanupTempFile(whole.encFilePath)
		await cleanupTempFile(streamed.encFilePath)
	})

	it('computes a first-frame sidecar when a stream yields byte view chunks', async () => {
		const webp = animatedWebp()
		const view = new DataView(webp.buffer, webp.byteOffset, webp.byteLength)
		const result = await encryptedStream({ stream: Readable.from([view]) }, 'sticker')
		expect(result.fileLength).toBe(webp.length)
		expect(result.firstFrameLength).toBe(152)
		expect(result.firstFrameSidecar).toHaveLength(10)
		await cleanupTempFile(result.encFilePath)
	})

	it('gives an animated WebP with a zeroed RIFF size no first-frame sidecar', async () => {
		const webp = animatedWebp()
		webp.writeUInt32LE(0, 4)
		const result = await encryptedStream(webp, 'sticker')
		expect(result.firstFrameSidecar).toBeUndefined()
		expect(result.firstFrameLength).toBeUndefined()
		await cleanupTempFile(result.encFilePath)
	})

	it('gives an animated WebP whose RIFF size disagrees with the file no first-frame sidecar', async () => {
		const webp = Buffer.concat([animatedWebp(), Buffer.alloc(1)])
		const result = await encryptedStream(webp, 'sticker')
		expect(result.firstFrameSidecar).toBeUndefined()
		expect(result.firstFrameLength).toBeUndefined()
		await cleanupTempFile(result.encFilePath)
	})

	it('gives a JPEG with empty frame and scan headers no scans sidecar', async () => {
		const jpeg = Buffer.concat([
			Buffer.from([0xff, 0xd8]),
			segment(0xc2, Buffer.alloc(0)),
			segment(0xda, Buffer.alloc(0)),
			Buffer.alloc(32, 0x11),
			segment(0xda, Buffer.alloc(0)),
			Buffer.alloc(32, 0x11),
			segment(0xda, Buffer.alloc(0)),
			Buffer.alloc(32, 0x11),
			Buffer.from([0xff, 0xd9])
		])
		const result = await encryptedStream(jpeg, 'image')
		expect(result.scansSidecar).toBeUndefined()
		expect(result.scanLengths).toBeUndefined()
		await cleanupTempFile(result.encFilePath)
	})

	it('gives a JPEG whose frame header component count disagrees with its length no scans sidecar', async () => {
		const jpeg = progressiveJpeg()
		jpeg[11] = 8
		const result = await encryptedStream(jpeg, 'image')
		expect(result.scansSidecar).toBeUndefined()
		expect(result.scanLengths).toBeUndefined()
		await cleanupTempFile(result.encFilePath)
	})

	it('gives a JPEG whose scan header component count disagrees with its length no scans sidecar', async () => {
		const jpeg = progressiveJpeg()
		jpeg[25] = 1
		const result = await encryptedStream(jpeg, 'image')
		expect(result.scansSidecar).toBeUndefined()
		expect(result.scanLengths).toBeUndefined()
		await cleanupTempFile(result.encFilePath)
	})

	it('gives a JPEG with a scan before the frame header no scans sidecar', async () => {
		const jpeg = Buffer.concat([
			Buffer.from([0xff, 0xd8]),
			segment(0xda, scanHeader),
			Buffer.alloc(40, 0x11),
			segment(0xc2, frameHeader),
			segment(0xda, acScanHeader(1, 1, 5)),
			Buffer.alloc(40, 0x22),
			segment(0xda, acScanHeader(1, 6, 63)),
			Buffer.alloc(40, 0x33),
			Buffer.from([0xff, 0xd9])
		])
		const result = await encryptedStream(jpeg, 'image')
		expect(result.scansSidecar).toBeUndefined()
		expect(result.scanLengths).toBeUndefined()
		await cleanupTempFile(result.encFilePath)
	})

	it('gives an animated WebP without ANIM no first-frame sidecar', async () => {
		const webp = animatedWebp()
		webp.write('JUNK', 30, 'latin1')
		const result = await encryptedStream(webp, 'sticker')
		expect(result.firstFrameSidecar).toBeUndefined()
		await cleanupTempFile(result.encFilePath)
	})

	it('gives an animated WebP with a chunk overrunning the RIFF extent no first-frame sidecar', async () => {
		const webp = animatedWebp()
		webp.writeUInt32LE(1000, webp.length - 54)
		const result = await encryptedStream(webp, 'sticker')
		expect(result.firstFrameSidecar).toBeUndefined()
		await cleanupTempFile(result.encFilePath)
	})

	it('gives a JPEG with zero frame height no scans sidecar', async () => {
		const jpeg = progressiveJpeg()
		jpeg[7] = 0
		jpeg[8] = 0
		const result = await encryptedStream(jpeg, 'image')
		expect(result.scansSidecar).toBeUndefined()
		await cleanupTempFile(result.encFilePath)
	})

	it('gives a JPEG with an empty scan no scans sidecar', async () => {
		const jpeg = Buffer.concat([
			Buffer.from([0xff, 0xd8]),
			segment(0xc2, frameHeader),
			segment(0xda, scanHeader),
			segment(0xda, acScanHeader(1, 1, 5)),
			Buffer.alloc(40, 0x22),
			segment(0xda, acScanHeader(1, 6, 63)),
			Buffer.alloc(40, 0x33),
			Buffer.from([0xff, 0xd9])
		])
		const result = await encryptedStream(jpeg, 'image')
		expect(result.scansSidecar).toBeUndefined()
		await cleanupTempFile(result.encFilePath)
	})

	it('computes a scans sidecar when fill bytes precede a scan marker', async () => {
		const jpeg = progressiveJpeg()
		const filled = Buffer.concat([jpeg.subarray(0, 75), Buffer.from([0xff, 0xff]), jpeg.subarray(75)])
		const result = await encryptedStream(filled, 'image')
		expect(result.scanLengths).toEqual([75, 52, 50])
		expect(result.scansSidecar).toHaveLength(30)
		await cleanupTempFile(result.encFilePath)
	})

	it('omits scans sidecar when the final scan ends inside the previous aligned block', async () => {
		// WAAlignChunkLengthsToMultipleOfAesBlockSize merges the final scan into the previous chunk
		// when cumulative plaintext <= previous aligned end, so WAProgressiveJpegGetPJpegDetails rejects it.
		const jpeg = Buffer.concat([
			Buffer.from([0xff, 0xd8]),
			segment(0xc2, frameHeader),
			segment(0xda, scanHeader),
			Buffer.alloc(224, 0x11),
			segment(0xda, acScanHeader(1, 1, 5)),
			Buffer.alloc(228, 0x22),
			segment(0xda, acScanHeader(1, 6, 63)),
			Buffer.alloc(1, 0x33),
			Buffer.from([0xff, 0xd9])
		])
		expect(jpeg).toHaveLength(510)
		const result = await encryptedStream(jpeg, 'image')
		expect(result.fileLength).toBe(510)
		expect(result.scanLengths).toBeUndefined()
		expect(result.scansSidecar).toBeUndefined()
		await cleanupTempFile(result.encFilePath)
	})

	it('gives a JPEG whose DC scan has a nonzero spectral end no scans sidecar', async () => {
		const jpeg = progressiveJpeg()
		jpeg[33] = 63
		const result = await encryptedStream(jpeg, 'image')
		expect(result.scansSidecar).toBeUndefined()
		expect(result.scanLengths).toBeUndefined()
		await cleanupTempFile(result.encFilePath)
	})

	it('gives a JPEG whose scan names a component the frame does not declare no scans sidecar', async () => {
		const jpeg = progressiveJpeg()
		jpeg[80] = 9
		const result = await encryptedStream(jpeg, 'image')
		expect(result.scansSidecar).toBeUndefined()
		expect(result.scanLengths).toBeUndefined()
		await cleanupTempFile(result.encFilePath)
	})

	it('gives a JPEG whose scan repeats a component no scans sidecar', async () => {
		const jpeg = progressiveJpeg()
		jpeg[28] = 1
		const result = await encryptedStream(jpeg, 'image')
		expect(result.scansSidecar).toBeUndefined()
		await cleanupTempFile(result.encFilePath)
	})

	it('gives a JPEG whose frame repeats a component no scans sidecar', async () => {
		const jpeg = progressiveJpeg()
		jpeg[15] = 1
		const result = await encryptedStream(jpeg, 'image')
		expect(result.scansSidecar).toBeUndefined()
		await cleanupTempFile(result.encFilePath)
	})

	it('gives a JPEG with a multi-component AC scan no scans sidecar', async () => {
		const jpeg = Buffer.concat([
			Buffer.from([0xff, 0xd8]),
			segment(0xc2, frameHeader),
			segment(0xda, scanHeader),
			Buffer.alloc(40, 0x11),
			segment(0xda, Buffer.from([2, 1, 0, 2, 0x11, 1, 5, 0])),
			Buffer.alloc(40, 0x22),
			segment(0xda, acScanHeader(1, 6, 63)),
			Buffer.alloc(40, 0x33),
			Buffer.from([0xff, 0xd9])
		])
		const result = await encryptedStream(jpeg, 'image')
		expect(result.scansSidecar).toBeUndefined()
		await cleanupTempFile(result.encFilePath)
	})

	it('gives a JPEG with invalid successive approximation values no scans sidecar', async () => {
		const jpeg = progressiveJpeg()
		jpeg[34] = 0xee
		const result = await encryptedStream(jpeg, 'image')
		expect(result.scansSidecar).toBeUndefined()
		await cleanupTempFile(result.encFilePath)
	})

	it('computes a scans sidecar when a comment segment follows the final scan', async () => {
		const jpeg = progressiveJpeg()
		const commented = Buffer.concat([jpeg.subarray(0, -2), segment(0xfe, Buffer.alloc(20, 0x63)), jpeg.subarray(-2)])
		const mediaKey = Buffer.alloc(32, 0x2a)
		const whole = await encryptedStream(commented, 'image', { mediaKey })
		const split = await encryptedStream(
			{ stream: Readable.from([commented.subarray(0, -2), commented.subarray(-2)]) },
			'image',
			{ mediaKey }
		)
		expect(whole.scanLengths).toEqual([75, 50, 74])
		expect(whole.scansSidecar).toHaveLength(30)
		expect(split.scanLengths).toEqual(whole.scanLengths)
		expect(split.scansSidecar).toEqual(whole.scansSidecar)
		await cleanupTempFile(whole.encFilePath)
		await cleanupTempFile(split.encFilePath)
	})

	it('computes the same scans sidecar when a comment segment between scans arrives split', async () => {
		const jpeg = progressiveJpeg()
		const commented = Buffer.concat([jpeg.subarray(0, 75), segment(0xfe, Buffer.alloc(20, 0x63)), jpeg.subarray(75)])
		const mediaKey = Buffer.alloc(32, 0x2a)
		const whole = await encryptedStream(commented, 'image', { mediaKey })
		const split = await encryptedStream(
			{ stream: Readable.from([commented.subarray(0, 99), commented.subarray(99)]) },
			'image',
			{ mediaKey }
		)
		expect(whole.scanLengths).toEqual([75, 74, 50])
		expect(split.scanLengths).toEqual(whole.scanLengths)
		expect(split.scansSidecar).toEqual(whole.scansSidecar)
		await cleanupTempFile(whole.encFilePath)
		await cleanupTempFile(split.encFilePath)
	})

	it('computes the same scans sidecar when fill bytes before a scan marker arrive split', async () => {
		const jpeg = progressiveJpeg()
		const filled = Buffer.concat([jpeg.subarray(0, 75), Buffer.alloc(40, 0xff), jpeg.subarray(75)])
		const mediaKey = Buffer.alloc(32, 0x2a)
		const whole = await encryptedStream(filled, 'image', { mediaKey })
		const split = await encryptedStream(
			{ stream: Readable.from([filled.subarray(0, 100), filled.subarray(100)]) },
			'image',
			{
				mediaKey
			}
		)
		expect(whole.scanLengths).toEqual([75, 90, 50])
		expect(split.scanLengths).toEqual(whole.scanLengths)
		expect(split.scansSidecar).toEqual(whole.scansSidecar)
		await cleanupTempFile(whole.encFilePath)
		await cleanupTempFile(split.encFilePath)
	})

	it('computes a scans sidecar when fill bytes precede the EOI marker', async () => {
		const jpeg = progressiveJpeg()
		const filled = Buffer.concat([jpeg.subarray(0, -2), Buffer.alloc(40, 0xff), jpeg.subarray(-2)])
		const mediaKey = Buffer.alloc(32, 0x2a)
		const whole = await encryptedStream(filled, 'image', { mediaKey })
		const split = await encryptedStream(
			{ stream: Readable.from([filled.subarray(0, 200), filled.subarray(200)]) },
			'image',
			{
				mediaKey
			}
		)
		expect(whole.scanLengths).toEqual([75, 50, 90])
		expect(split.scanLengths).toEqual(whole.scanLengths)
		expect(split.scansSidecar).toEqual(whole.scansSidecar)
		await cleanupTempFile(whole.encFilePath)
		await cleanupTempFile(split.encFilePath)
	})

	it('computes the same scans sidecar when a stuffed byte after fill bytes arrives split', async () => {
		const jpeg = progressiveJpeg()
		const stuffed = Buffer.concat([jpeg.subarray(0, 75), Buffer.alloc(40, 0xff), Buffer.from([0]), jpeg.subarray(75)])
		const mediaKey = Buffer.alloc(32, 0x2a)
		const whole = await encryptedStream(stuffed, 'image', { mediaKey })
		const split = await encryptedStream(
			{ stream: Readable.from([stuffed.subarray(0, 100), stuffed.subarray(100)]) },
			'image',
			{ mediaKey }
		)
		expect(whole.scanLengths).toEqual([116, 50, 50])
		expect(split.scanLengths).toEqual(whole.scanLengths)
		expect(split.scansSidecar).toEqual(whole.scansSidecar)
		await cleanupTempFile(whole.encFilePath)
		await cleanupTempFile(split.encFilePath)
	})

	it('gives a JPEG with a refinement scan before any initial scan no scans sidecar', async () => {
		const jpeg = progressiveJpeg()
		jpeg[84] = 0x10
		const result = await encryptedStream(jpeg, 'image')
		expect(result.scansSidecar).toBeUndefined()
		expect(result.scanLengths).toBeUndefined()
		await cleanupTempFile(result.encFilePath)
	})

	it('gives a JPEG that repeats an initial scan no scans sidecar', async () => {
		const jpeg = Buffer.concat([
			Buffer.from([0xff, 0xd8]),
			segment(0xc2, frameHeader),
			segment(0xda, scanHeader),
			Buffer.alloc(40, 0x11),
			segment(0xda, acScanHeader(1, 1, 5)),
			Buffer.alloc(40, 0x22),
			segment(0xda, acScanHeader(1, 1, 5)),
			Buffer.alloc(40, 0x33),
			Buffer.from([0xff, 0xd9])
		])
		const result = await encryptedStream(jpeg, 'image')
		expect(result.scansSidecar).toBeUndefined()
		await cleanupTempFile(result.encFilePath)
	})

	it('computes a scans sidecar for an initial scan followed by its refinement', async () => {
		const dcInitial = Buffer.from(scanHeader)
		dcInitial[9] = 1
		const dcRefinement = Buffer.from(scanHeader)
		dcRefinement[9] = 0x10
		const jpeg = Buffer.concat([
			Buffer.from([0xff, 0xd8]),
			segment(0xc2, frameHeader),
			segment(0xda, dcInitial),
			Buffer.alloc(40, 0x11),
			segment(0xda, dcRefinement),
			Buffer.alloc(40, 0x22),
			segment(0xda, acScanHeader(1, 1, 63)),
			Buffer.alloc(40, 0x33),
			Buffer.from([0xff, 0xd9])
		])
		const result = await encryptedStream(jpeg, 'image')
		expect(result.scanLengths).toEqual([75, 54, 50])
		expect(result.scansSidecar).toHaveLength(30)
		await cleanupTempFile(result.encFilePath)
	})

	it('omits scans sidecar when nonfinal scans round to the same AES block boundary', async () => {
		// WAAlignChunkLengthsToMultipleOfAesBlockSize drops a scan whose cumulative offset does not
		// advance past the previous 16-byte aligned end, failing WAProgressiveJpegGetPJpegDetails validation.
		const jpeg = Buffer.concat([
			Buffer.from([0xff, 0xd8]),
			segment(0xc2, frameHeader),
			segment(0xda, scanHeader),
			Buffer.alloc(382, 0x11),
			segment(0xda, acScanHeader(1, 1, 5)),
			Buffer.alloc(5, 0x22),
			segment(0xda, acScanHeader(1, 6, 63)),
			Buffer.alloc(40, 0x33),
			Buffer.from([0xff, 0xd9])
		])
		const mediaKey = Buffer.alloc(32, 0x2a)
		const whole = await encryptedStream(jpeg, 'image', { mediaKey })
		const split = await encryptedStream(
			{ stream: Readable.from([jpeg.subarray(0, 420), jpeg.subarray(420)]) },
			'image',
			{
				mediaKey
			}
		)
		expect(whole.fileLength).toBe(jpeg.length)
		expect(whole.scanLengths).toBeUndefined()
		expect(whole.scansSidecar).toBeUndefined()
		expect(split.scanLengths).toBeUndefined()
		expect(split.scansSidecar).toBeUndefined()
		await cleanupTempFile(whole.encFilePath)
		await cleanupTempFile(split.encFilePath)
	})

	it('computes the same scans sidecar when large segments between scans arrive split', async () => {
		const jpeg = progressiveJpeg()
		const comment = Buffer.concat([Buffer.from([0xff, 0xfe, 0xff, 0xff]), Buffer.alloc(65533, 0x63)])
		const commented = Buffer.concat([
			jpeg.subarray(0, 75),
			comment,
			comment,
			comment,
			comment,
			comment,
			jpeg.subarray(75)
		])
		const mediaKey = Buffer.alloc(32, 0x2a)
		const whole = await encryptedStream(commented, 'image', { mediaKey })
		const split = await encryptedStream(
			{ stream: Readable.from([commented.subarray(0, 200000), commented.subarray(200000)]) },
			'image',
			{ mediaKey }
		)
		expect(whole.scanLengths).toEqual([75, 50 + 5 * comment.length, 50])
		expect(whole.scansSidecar).toHaveLength(30)
		expect(split.scanLengths).toEqual(whole.scanLengths)
		expect(split.scansSidecar).toEqual(whole.scansSidecar)
		await cleanupTempFile(whole.encFilePath)
		await cleanupTempFile(split.encFilePath)
	})

	it('gives a JPEG with an AC scan before the initial DC scan no scans sidecar', async () => {
		const jpeg = Buffer.concat([
			Buffer.from([0xff, 0xd8]),
			segment(0xc2, frameHeader),
			segment(0xda, acScanHeader(1, 1, 5)),
			Buffer.alloc(40, 0x11),
			segment(0xda, scanHeader),
			Buffer.alloc(40, 0x22),
			segment(0xda, acScanHeader(1, 6, 63)),
			Buffer.alloc(40, 0x33),
			Buffer.from([0xff, 0xd9])
		])
		const result = await encryptedStream(jpeg, 'image')
		expect(result.scansSidecar).toBeUndefined()
		expect(result.scanLengths).toBeUndefined()
		await cleanupTempFile(result.encFilePath)
	})

	it('gives a JPEG with unmarked bytes between segments no scans sidecar', async () => {
		const jpeg = progressiveJpeg()
		const unmarked = Buffer.concat([jpeg.subarray(0, 21), Buffer.from([0x11]), jpeg.subarray(21)])
		const result = await encryptedStream(unmarked, 'image')
		expect(result.scansSidecar).toBeUndefined()
		expect(result.scanLengths).toBeUndefined()
		await cleanupTempFile(result.encFilePath)
	})

	it('gives a JPEG with a stuffed byte outside a scan no scans sidecar', async () => {
		const jpeg = progressiveJpeg()
		const stuffed = Buffer.concat([jpeg.subarray(0, 21), Buffer.from([0xff, 0x00]), jpeg.subarray(21)])
		const result = await encryptedStream(stuffed, 'image')
		expect(result.scansSidecar).toBeUndefined()
		expect(result.scanLengths).toBeUndefined()
		await cleanupTempFile(result.encFilePath)
	})

	it('gives a JPEG with invalid sampling factors no scans sidecar', async () => {
		const jpeg = progressiveJpeg()
		jpeg[13] = 0x51
		const result = await encryptedStream(jpeg, 'image')
		expect(result.scansSidecar).toBeUndefined()
		await cleanupTempFile(result.encFilePath)
	})
})

describe('real media fixtures sidecars', () => {
	const mediaFixturesDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/media')
	const readFixture = (name: string) => fs.readFileSync(path.join(mediaFixturesDir, name))
	const mediaKey = Buffer.alloc(32, 0x42)

	const chunkBuffer = (buf: Buffer, size: number) => {
		const parts: Buffer[] = []
		for (let i = 0; i < buf.length; i += size) {
			parts.push(buf.subarray(i, i + size))
		}

		return parts
	}

	const expectedScansSidecar = async (encFilePath: string, scanLengths: number[]) => {
		const { iv, macKey } = await getMediaKeys(mediaKey, 'image')
		const encrypted = await fs.promises.readFile(encFilePath)
		const aligned = alignScanLengthsToAesBlocks(scanLengths, encrypted.length)
		expect(aligned).toHaveLength(scanLengths.length)

		const entries: Buffer[] = []
		let prevBlock: Uint8Array = iv
		let offset = 0
		for (const len of aligned) {
			const seg = encrypted.subarray(offset, offset + len)
			entries.push(Crypto.createHmac('sha256', macKey!).update(prevBlock).update(seg).digest().subarray(0, 10))
			prevBlock = seg.subarray(seg.length - 16)
			offset += len
		}

		return Buffer.concat(entries)
	}

	it('computes exact scansSidecar and scanLengths for a real progressive JPEG (buffer and tiny chunks)', async () => {
		const jpeg = readFixture('progressive.jpg')
		const whole = await encryptedStream(jpeg, 'image', { mediaKey })
		const streamed = await encryptedStream({ stream: Readable.from(chunkBuffer(jpeg, 13)) }, 'image', { mediaKey })
		try {
			expect(whole.scanLengths).toBeDefined()
			expect(whole.scanLengths!.length).toBeGreaterThanOrEqual(3)
			expect(whole.scanLengths!.reduce((a, b) => a + b, 0)).toBe(jpeg.length - 2)
			expect(whole.scansSidecar).toEqual(await expectedScansSidecar(whole.encFilePath, whole.scanLengths!))
			expect(streamed.scanLengths).toEqual(whole.scanLengths)
			expect(streamed.scansSidecar).toEqual(whole.scansSidecar)

			// Verify WA Web's partial-download flow (WAWebCryptoImageStreamer / WAMediaCrypto.decryptPartialChunks):
			// downloading only the first aligned scan lets the receiver verify the MAC and recover scan 1 plaintext.
			const { iv, cipherKey, macKey } = await getMediaKeys(mediaKey, 'image')
			const encrypted = await fs.promises.readFile(whole.encFilePath)
			const firstAligned = Math.ceil(whole.scanLengths![0]! / 16) * 16
			const firstChunk = encrypted.subarray(0, firstAligned)
			const firstMac = Crypto.createHmac('sha256', macKey!).update(iv).update(firstChunk).digest().subarray(0, 10)
			expect(firstMac).toEqual(whole.scansSidecar!.subarray(0, 10))
			const decipher = Crypto.createDecipheriv('aes-256-cbc', cipherKey, iv)
			decipher.setAutoPadding(false)
			const decryptedPrefix = Buffer.concat([decipher.update(firstChunk), decipher.final()])
			expect(decryptedPrefix.subarray(0, whole.scanLengths![0]!)).toEqual(jpeg.subarray(0, whole.scanLengths![0]!))
		} finally {
			await cleanupTempFile(whole.encFilePath)
			await cleanupTempFile(streamed.encFilePath)
		}
	})

	it('computes exact scansSidecar for a real progressive JPEG with restart markers', async () => {
		const jpeg = readFixture('progressive-restart.jpg')
		const result = await encryptedStream(jpeg, 'image', { mediaKey })
		try {
			expect(result.scanLengths).toBeDefined()
			expect(result.scanLengths!.length).toBeGreaterThanOrEqual(3)
			expect(result.scanLengths!.reduce((a, b) => a + b, 0)).toBe(jpeg.length - 2)
			expect(result.scansSidecar).toEqual(await expectedScansSidecar(result.encFilePath, result.scanLengths!))
		} finally {
			await cleanupTempFile(result.encFilePath)
		}
	})

	it('omits scansSidecar for a real 2-scan progressive JPEG', async () => {
		const jpeg = readFixture('progressive-2scans.jpg')
		const result = await encryptedStream(jpeg, 'image', { mediaKey })
		try {
			expect(result.fileLength).toBe(jpeg.length)
			expect(result.scansSidecar).toBeUndefined()
			expect(result.scanLengths).toBeUndefined()
		} finally {
			await cleanupTempFile(result.encFilePath)
		}
	})

	it('omits scansSidecar for a real baseline JPEG', async () => {
		const jpeg = readFixture('baseline.jpg')
		const result = await encryptedStream(jpeg, 'image', { mediaKey })
		try {
			expect(result.fileLength).toBe(jpeg.length)
			expect(result.scansSidecar).toBeUndefined()
			expect(result.scanLengths).toBeUndefined()
		} finally {
			await cleanupTempFile(result.encFilePath)
		}
	})

	it('computes exact firstFrameSidecar for a real animated WebP with EXIF (buffer and tiny chunks)', async () => {
		const webp = readFixture('animated.webp')
		const whole = await encryptedStream(webp, 'sticker', { mediaKey })
		const streamed = await encryptedStream({ stream: Readable.from(chunkBuffer(webp, 7)) }, 'sticker', { mediaKey })
		try {
			const { iv, macKey } = await getMediaKeys(mediaKey, 'sticker')
			const encrypted = await fs.promises.readFile(whole.encFilePath)
			expect(whole.firstFrameLength).toBe(328)
			const aligned = Math.ceil(whole.firstFrameLength! / 16) * 16
			const expected = Crypto.createHmac('sha256', macKey!)
				.update(iv)
				.update(encrypted.subarray(0, aligned))
				.digest()
				.subarray(0, 10)
			expect(whole.firstFrameSidecar).toEqual(expected)
			expect(streamed.firstFrameLength).toBe(whole.firstFrameLength)
			expect(streamed.firstFrameSidecar).toEqual(whole.firstFrameSidecar)
		} finally {
			await cleanupTempFile(whole.encFilePath)
			await cleanupTempFile(streamed.encFilePath)
		}
	})

	it('omits firstFrameSidecar for a real static WebP', async () => {
		const webp = readFixture('static.webp')
		const result = await encryptedStream(webp, 'sticker', { mediaKey })
		try {
			expect(result.fileLength).toBe(webp.length)
			expect(result.firstFrameSidecar).toBeUndefined()
			expect(result.firstFrameLength).toBeUndefined()
		} finally {
			await cleanupTempFile(result.encFilePath)
		}
	})

	it('computes exact streamingSidecar for a real MP4 video and leaves other sidecars unset', async () => {
		const mp4 = readFixture('sample.mp4')
		const result = await encryptedStream(mp4, 'video', { mediaKey })
		try {
			const { iv, macKey } = await getMediaKeys(mediaKey, 'video')
			const encrypted = await fs.promises.readFile(result.encFilePath)
			const expected = Crypto.createHmac('sha256', macKey!)
				.update(Buffer.concat([iv, encrypted]))
				.digest()
				.subarray(0, 10)
			expect(result.streamingSidecar).toEqual(expected)
			expect(result.firstFrameSidecar).toBeUndefined()
			expect(result.scansSidecar).toBeUndefined()
		} finally {
			await cleanupTempFile(result.encFilePath)
		}
	})

	const box = (type: string, size: number, wide = false) => {
		const header = Buffer.alloc(wide ? 16 : 8)
		header.writeUInt32BE(wide ? 1 : size + 8)
		header.write(type, 4, 'latin1')
		if (wide) header.writeBigUInt64BE(BigInt(size + 16), 8)
		return Buffer.concat([header, Buffer.alloc(size, 7)])
	}

	const ftyp = box('ftyp', 24)
	it.each([
		['the index comes first', [ftyp, box('moov', 300), box('mdat', 5000)], true],
		['the index comes last', [ftyp, box('mdat', 5000), box('moov', 300)], false],
		['a long filler comes before the media', [ftyp, box('free', 90_000), box('mdat', 5000), box('moov', 300)], false],
		['a box has a 64-bit size', [ftyp, box('free', 40, true), box('mdat', 5000, true), box('moov', 300)], false],
		['a box has an impossible size', [ftyp, Buffer.from([0, 0, 0, 3, 0x66, 0x72, 0x65, 0x65]), box('mdat', 50)], true],
		['it is not an MP4', [Buffer.from('OggS'), Buffer.alloc(500, 1), box('mdat', 50)], true]
	])('sends a streaming sidecar only if the file plays while it downloads: %s', async (_, parts, hasSidecar) => {
		const file = Buffer.concat(parts)
		const chunks = Array.from({ length: Math.ceil(file.length / 7) }, (_, i) => file.subarray(i * 7, i * 7 + 7))
		for (const media of [file, { stream: Readable.from(chunks) }]) {
			const result = await encryptedStream(media, 'video', { mediaKey })
			try {
				expect(!!result.streamingSidecar?.length).toBe(hasSidecar)
				expect(result.fileLength).toBe(file.length)
			} finally {
				await cleanupTempFile(result.encFilePath)
			}
		}
	})

	it('gates each sidecar strictly to its media type', async () => {
		const progAsDoc = await encryptedStream(readFixture('progressive.jpg'), 'document', { mediaKey })
		const animAsImage = await encryptedStream(readFixture('animated.webp'), 'image', { mediaKey })
		const mp4AsDoc = await encryptedStream(readFixture('sample.mp4'), 'document', { mediaKey })
		try {
			expect(progAsDoc.scansSidecar).toBeUndefined()
			expect(progAsDoc.scanLengths).toBeUndefined()
			expect(animAsImage.firstFrameSidecar).toBeUndefined()
			expect(animAsImage.firstFrameLength).toBeUndefined()
			expect(mp4AsDoc.streamingSidecar).toBeUndefined()
		} finally {
			await cleanupTempFile(progAsDoc.encFilePath)
			await cleanupTempFile(animAsImage.encFilePath)
			await cleanupTempFile(mp4AsDoc.encFilePath)
		}
	})

	it('encrypts malformed real fixtures cleanly without sidecars', async () => {
		const truncatedJpg = readFixture('progressive.jpg').subarray(0, -10)
		const trailingJpg = Buffer.concat([readFixture('progressive.jpg'), Buffer.from([0x00])])
		const truncatedWebp = readFixture('animated.webp').subarray(0, -10)

		const r1 = await encryptedStream(Buffer.from(truncatedJpg), 'image', { mediaKey })
		const r2 = await encryptedStream(trailingJpg, 'image', { mediaKey })
		const r3 = await encryptedStream(Buffer.from(truncatedWebp), 'sticker', { mediaKey })
		try {
			expect(r1.fileLength).toBe(truncatedJpg.length)
			expect(r1.scansSidecar).toBeUndefined()
			expect(r2.fileLength).toBe(trailingJpg.length)
			expect(r2.scansSidecar).toBeUndefined()
			expect(r3.fileLength).toBe(truncatedWebp.length)
			expect(r3.firstFrameSidecar).toBeUndefined()
			expect(r3.firstFrameLength).toBeUndefined()
		} finally {
			await cleanupTempFile(r1.encFilePath)
			await cleanupTempFile(r2.encFilePath)
			await cleanupTempFile(r3.encFilePath)
		}
	})
})
