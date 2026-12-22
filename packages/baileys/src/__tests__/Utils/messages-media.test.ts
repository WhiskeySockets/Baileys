import { jest } from '@jest/globals'
import * as Crypto from 'crypto'
import nodeFs, * as fs from 'fs'
import * as http from 'http'
import { Agent, globalAgent } from 'https'
import * as net from 'net'
import * as os from 'os'
import * as path from 'path'
import { Readable } from 'stream'
import type { MediaConnInfo, SocketConfig } from '../../Types'
import type { ILogger } from '../../Utils/logger'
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

		try {
			await expect(upload()).resolves.toMatchObject({ directPath: '/media' })
			expect(received).toHaveLength(1)
			expect(received[0]!.body).toBe(content)
			expect(received[0]!.headers['content-length']).toBe(content.length.toString())
			expect(received[0]!.headers['transfer-encoding']).toBeUndefined()
		} finally {
			agent.createConnection = createConnection
			server.closeAllConnections()
			await new Promise(resolve => server.close(resolve))
		}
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

		const headers = { authorization: 'secret' }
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

describe('encryptedStream', () => {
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
