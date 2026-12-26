import { randomBytes } from 'crypto'
import { promises as fs } from 'fs'
import * as http from 'http'
import * as https from 'https'
import * as net from 'net'
import { tmpdir } from 'os'
import { join } from 'path'
import { Readable } from 'stream'
import type { SocketConfig } from '../../Types'
import { getWAUploadToServer, toBuffer } from '../../Utils/messages-media'

const logger = {
	level: 'silent',
	child: () => logger,
	trace() {},
	debug() {},
	info() {},
	warn() {},
	error() {}
}

type Answer = (res: http.ServerResponse) => void

const accepts: Answer = res => res.end(JSON.stringify({ url: 'https://mmg.whatsapp.net/a', direct_path: '/a' }))
const failures: [string, Answer][] = [
	[
		'an answer that breaks off',
		res => void res.writeHead(200, { 'content-length': 100 }).write('{', () => res.destroy())
	],
	['a redirect to a broken address', res => res.writeHead(307, { location: 'https://[' }).end()],
	['a redirect from https to http', res => res.writeHead(307, { location: 'http://plain.example.com/a' }).end()]
]

describe('an upload when a host fails while it answers', () => {
	const content = randomBytes(100_000)
	const filePath = join(tmpdir(), 'baileys-upload-' + randomBytes(6).toString('hex'))
	let server: http.Server
	let agent: https.Agent
	let answers: Record<string, Answer>
	let connections: net.Socket[]
	let received: { host: string; body: Buffer }[]
	/** answers the first host before its file has arrived, and doesn't read the file */
	let answerEarly: ((socket: net.Socket) => void) | undefined

	beforeAll(async () => {
		await fs.writeFile(filePath, content)
		server = http.createServer((req, res) => {
			if (answerEarly && req.headers.host === 'one.example.com') return answerEarly(req.socket)

			const chunks: Buffer[] = []
			req.on('data', chunk => chunks.push(chunk))
			req.on('end', () => {
				const host = req.headers.host!
				received.push({ host, body: Buffer.concat(chunks) })
				const answer = answers[host] ?? accepts
				answer(res)
			})
		})
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
	})

	beforeEach(() => {
		received = []
		answers = {}
		answerEarly = undefined
		// sends each request to the local server, without TLS. Like a proxy agent, it takes http and https
		agent = new https.Agent({ keepAlive: true })
		const { port } = server.address() as net.AddressInfo
		connections = []
		const createConnection = () => {
			const connection = net.connect(port, '127.0.0.1')
			connections.push(connection)
			return connection
		}

		Object.assign(agent, { protocol: undefined, createConnection })
	})

	afterEach(() => agent.destroy())

	afterAll(async () => {
		server.closeAllConnections()
		await new Promise(resolve => server.close(resolve))
		await fs.unlink(filePath)
	})

	const upload = (newsletter = false, file = filePath, fetchAgent: unknown = agent) =>
		getWAUploadToServer(
			{ customUploadHosts: [], fetchAgent, logger, options: {} } as unknown as SocketConfig,
			async () => ({
				auth: 'auth',
				ttl: 60,
				fetchDate: new Date(),
				hosts: ['one.example.com', 'two.example.com'].map(hostname => ({ hostname, maxContentLengthBytes: 1e9 }))
			})
		)(file, { fileEncSha256B64: 'abc', mediaType: 'document', newsletter })

	describe.each(failures)('%s', (_, fails) => {
		it.each([false, true])('goes to the next host with the whole file (channel: %s)', async newsletter => {
			answers = { 'one.example.com': fails, 'two.example.com': accepts }
			await expect(upload(newsletter)).resolves.toMatchObject({ directPath: '/a' })
			expect(received.map(({ host }) => host)).toEqual(['one.example.com', 'two.example.com'])
			expect(received.every(({ body }) => body.equals(content))).toBe(true)
		})

		it('fails when no host is left', async () => {
			answers = { 'one.example.com': fails, 'two.example.com': fails }
			await expect(upload()).rejects.toThrow('Media upload failed on all hosts')
			expect(received).toHaveLength(2)
		})

		it('does not disturb other uploads', async () => {
			answers = { 'one.example.com': fails, 'two.example.com': accepts }
			const results = await Promise.all(Array.from({ length: 10 }, () => upload()))
			expect(results.map(({ directPath }) => directPath)).toEqual(Array(10).fill('/a'))
			const hosts = received.map(({ host }) => host)
			expect(hosts.filter(host => host === 'one.example.com')).toHaveLength(10)
			expect(hosts.filter(host => host === 'two.example.com')).toHaveLength(10)
		})
	})

	describe('when a host answers before it has the whole file', () => {
		const bigFile = filePath + '-big'
		beforeAll(() => fs.writeFile(bigFile, Buffer.alloc(8_000_000)))
		afterAll(() => fs.unlink(bigFile))

		it.each([
			['an error', '500 Internal Server Error\r\n'],
			['a redirect', '307 Temporary Redirect\r\nLocation: https://two.example.com/a\r\n'],
			['a redirect to a broken address', '307 Temporary Redirect\r\nLocation: https://[\r\n']
		])('stops sending after %s', async (_, answer) => {
			answerEarly = socket => void socket.write(`HTTP/1.1 ${answer}Content-Length: 0\r\n\r\n`)
			await expect(upload(false, bigFile)).resolves.toMatchObject({ directPath: '/a' })
			expect(connections).toHaveLength(2)
			expect(connections[0]!.destroyed).toBe(true)
		})

		it.each([
			['a redirect', 'https://two.example.com/a'],
			['a redirect to a broken address', 'https://[']
		])('stops sending after %s that is not finished either', async (_, location) => {
			answerEarly = socket =>
				void socket.write(`HTTP/1.1 307 Temporary Redirect\r\nLocation: ${location}\r\nContent-Length: 100\r\n\r\n{`)
			await expect(upload(false, bigFile)).resolves.toMatchObject({ directPath: '/a' })
			expect(connections).toHaveLength(2)
			expect(connections[0]!.destroyed).toBe(true)
		})

		it('still reads the whole answer', async () => {
			answerEarly = socket => {
				socket.write('HTTP/1.1 200 OK\r\nContent-Length: 24\r\n\r\n{"direct_path"')
				setTimeout(() => socket.write(':"/early"}'), 50)
			}

			await expect(upload(false, bigFile)).resolves.toMatchObject({ directPath: '/early' })
			expect(received).toEqual([])
		})
	})

	it('uses the connection of a host again after a complete upload that it refused', async () => {
		answers = { 'one.example.com': res => res.writeHead(307, { location: 'https://[' }).end() }
		await upload()
		await upload()
		expect(received).toHaveLength(4)
		expect(connections).toHaveLength(2)
	})

	it('does not follow a redirect from https to http through an undici dispatcher', async () => {
		const origins: string[] = []
		const dispatcher = {
			dispatch: () => true,
			request: async ({ origin, body }: { origin: string; body: Readable }) => {
				await toBuffer(body)
				origins.push(origin)
				return origin === 'https://one.example.com'
					? { statusCode: 307, headers: { location: 'http://plain.example.com/a' }, body: Readable.from([]) }
					: { statusCode: 200, headers: {}, body: Readable.from([Buffer.from('{"direct_path":"/a"}')]) }
			}
		}
		await expect(upload(false, filePath, dispatcher)).resolves.toMatchObject({ directPath: '/a' })
		expect(origins).toEqual(['https://one.example.com', 'https://two.example.com'])
	})

	it('survives a redirect that breaks off through an undici dispatcher, and closes the file first', async () => {
		const files: Readable[] = []
		const dispatcher = {
			dispatch: () => true,
			request: async ({ body }: { body: Readable }) => {
				files.push(body)
				if (files.length > 1) {
					expect(files[0]!.destroyed).toBe(true)
					return { statusCode: 200, headers: {}, body: Readable.from([Buffer.from('{"direct_path":"/a"}')]) }
				}

				const answer = new Readable({ read: () => void setImmediate(() => answer.destroy(new Error('broken off'))) })
				return { statusCode: 307, headers: { location: 'https://two.example.com/a' }, body: answer }
			}
		}
		await expect(upload(false, filePath, dispatcher)).resolves.toMatchObject({ directPath: '/a' })
		expect(files).toHaveLength(2)
	})
})
