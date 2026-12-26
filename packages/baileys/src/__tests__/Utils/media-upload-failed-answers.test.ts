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

	it('stops sending the file to a host that redirects to a broken address', async () => {
		const bigFile = filePath + '-big'
		await fs.writeFile(bigFile, Buffer.alloc(8_000_000))
		answerEarly = socket =>
			void socket.write('HTTP/1.1 307 Temporary Redirect\r\nLocation: https://[\r\nContent-Length: 0\r\n\r\n')
		try {
			await expect(upload(false, bigFile)).resolves.toMatchObject({ directPath: '/a' })
			expect(connections).toHaveLength(2)
			expect(connections[0]!.destroyed).toBe(true)
		} finally {
			await fs.unlink(bigFile)
		}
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
})
