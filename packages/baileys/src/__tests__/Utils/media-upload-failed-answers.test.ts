import { randomBytes } from 'crypto'
import { promises as fs } from 'fs'
import * as http from 'http'
import * as https from 'https'
import * as net from 'net'
import { tmpdir } from 'os'
import { join } from 'path'
import type { SocketConfig } from '../../Types'
import { getWAUploadToServer } from '../../Utils/messages-media'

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
	['a redirect to a broken address', res => res.writeHead(307, { location: 'https://[' }).end()]
]

describe('an upload when a host fails while it answers', () => {
	const content = randomBytes(100_000)
	const filePath = join(tmpdir(), 'baileys-upload-' + randomBytes(6).toString('hex'))
	let server: http.Server
	let agent: https.Agent
	let answers: Record<string, Answer>
	let received: { host: string; body: Buffer }[]

	beforeAll(async () => {
		await fs.writeFile(filePath, content)
		server = http.createServer((req, res) => {
			const chunks: Buffer[] = []
			req.on('data', chunk => chunks.push(chunk))
			req.on('end', () => {
				const host = req.headers.host!
				received.push({ host, body: Buffer.concat(chunks) })
				answers[host]!(res)
			})
		})
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
	})

	beforeEach(() => {
		received = []
		// sends each https request to the local server, without TLS
		agent = new https.Agent({ keepAlive: true })
		const { port } = server.address() as net.AddressInfo
		Object.assign(agent, { createConnection: () => net.connect(port, '127.0.0.1') })
	})

	afterEach(() => agent.destroy())

	afterAll(async () => {
		server.closeAllConnections()
		await new Promise(resolve => server.close(resolve))
		await fs.unlink(filePath)
	})

	const upload = (newsletter = false) =>
		getWAUploadToServer(
			{ customUploadHosts: [], fetchAgent: agent, logger, options: {} } as unknown as SocketConfig,
			async () => ({
				auth: 'auth',
				ttl: 60,
				fetchDate: new Date(),
				hosts: ['one.example.com', 'two.example.com'].map(hostname => ({ hostname, maxContentLengthBytes: 1e9 }))
			})
		)(filePath, { fileEncSha256B64: 'abc', mediaType: 'document', newsletter })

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
			expect(received).toHaveLength(20)
		})
	})
})
