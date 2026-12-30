import { jest } from '@jest/globals'
import * as http from 'http'
import * as net from 'net'
import { Readable } from 'stream'
import type { HttpRequestOptions } from '../../Types'
import { fetchLatestBaileysVersion, fetchLatestWaWebVersion } from '../../Utils/generics'
import { httpFetch } from '../../Utils/http-request'
import { pretendRuntime } from '../TestUtils/runtime'

type Seen = { method?: string; url?: string; headers: http.IncomingHttpHeaders; body: string }

describe('httpFetch', () => {
	let server: http.Server
	let port: number
	let seen: Seen[]
	let respond: (req: Seen, res: http.ServerResponse) => void

	beforeEach(async () => {
		seen = []
		respond = (_, res) => res.end('ok')
		server = http.createServer((req, res) => {
			let body = ''
			req.on('data', chunk => (body += chunk))
			req.on('end', () => {
				const entry = { method: req.method, url: req.url, headers: req.headers, body }
				seen.push(entry)
				respond(entry, res)
			})
		})
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
		port = (server.address() as net.AddressInfo).port
	})

	afterEach(async () => {
		jest.restoreAllMocks()
		server.closeAllConnections()
		await new Promise(resolve => server.close(resolve))
	})

	/** sends every connection to the test server, whatever host was asked for */
	const makeProxyAgent = () => {
		class ProxyLikeAgent extends http.Agent {
			hosts: string[] = []
			createConnection(options: { host?: string }) {
				this.hosts.push(options.host!)
				return net.connect(port, '127.0.0.1')
			}
		}

		return new ProxyLikeAgent()
	}

	const asAgent = (agent: http.Agent) => agent as unknown as HttpRequestOptions['agent']
	const forbidFetch = () => jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('skipped the agent'))

	it('sends the request through a Node agent and never through fetch', async () => {
		const fetchSpy = forbidFetch()
		const agent = makeProxyAgent()
		const response = await httpFetch('http://target.invalid/path?q=1', {
			agent: asAgent(agent),
			method: 'POST',
			headers: { 'x-test': '1' },
			body: 'payload'
		})

		expect(await response.text()).toBe('ok')
		expect(response.url).toBe('http://target.invalid/path?q=1')
		expect(agent.hosts).toEqual(['target.invalid'])
		expect(seen[0]).toMatchObject({ method: 'POST', url: '/path?q=1', body: 'payload' })
		expect(seen[0]!.headers).toMatchObject({ host: 'target.invalid', 'x-test': '1' })
		expect(fetchSpy).not.toHaveBeenCalled()
	})

	it('follows redirects through the agent and keeps credentials on the original host', async () => {
		forbidFetch()
		const agent = makeProxyAgent()
		respond = ({ url }, res) => {
			if (url === '/start') {
				res.writeHead(302, { Location: 'http://other.invalid/end' })
			}

			res.end('done')
		}

		const response = await httpFetch('http://target.invalid/start', {
			agent: asAgent(agent),
			headers: { Authorization: 'secret', Accept: 'text/plain' }
		})
		expect(await response.text()).toBe('done')
		expect(agent.hosts).toEqual(['target.invalid', 'other.invalid'])
		expect(seen[0]!.headers.authorization).toBe('secret')
		expect(seen[1]!.headers.authorization).toBeUndefined()
		expect(seen[1]!.headers.accept).toBe('text/plain')
	})

	it('returns the redirect itself with redirect: manual', async () => {
		forbidFetch()
		respond = (_, res) => {
			res.writeHead(302, { Location: '/next' })
			res.end()
		}

		const response = await httpFetch('http://target.invalid/', { agent: asAgent(makeProxyAgent()), redirect: 'manual' })
		expect(response.status).toBe(302)
		expect(seen).toHaveLength(1)
	})

	it('stops following an endless redirect', async () => {
		forbidFetch()
		respond = (_, res) => {
			res.writeHead(302, { Location: '/again' })
			res.end()
		}

		await expect(httpFetch('http://target.invalid/', { agent: asAgent(makeProxyAgent()) })).rejects.toThrow(
			'Too many redirects'
		)
	})

	it('handles a response that has no body', async () => {
		forbidFetch()
		respond = (_, res) => {
			res.writeHead(204)
			res.end()
		}

		const response = await httpFetch('http://target.invalid/', { agent: asAgent(makeProxyAgent()) })
		expect(response.status).toBe(204)
		expect(response.body).toBeNull()
	})

	describe('on Node', () => {
		pretendRuntime(undefined)

		it('passes a dispatcher to fetch', async () => {
			const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok'))
			const dispatcher = { dispatch: () => true }
			await httpFetch('http://target.invalid/', { dispatcher })
			expect((fetchSpy.mock.calls[0]![1] as HttpRequestOptions).dispatcher).toBe(dispatcher)
		})
	})

	describe('on Bun, whose fetch ignores dispatchers', () => {
		pretendRuntime('1.5.0')

		const globalDispatcher = Symbol.for('undici.globalDispatcher.1')
		const globals = globalThis as unknown as Record<symbol, unknown>
		const originalDispatcher = globals[globalDispatcher]

		afterEach(() => {
			globals[globalDispatcher] = originalDispatcher
		})

		class ProxyAgent {
			requests: { origin: string; path: string; method: string }[] = []
			dispatch() {
				return true
			}

			async request(options: { origin: string; path: string; method: string }) {
				this.requests.push(options)
				return { statusCode: 200, headers: { 'x-from': 'dispatcher' }, body: Readable.from([Buffer.from('ok')]) }
			}
		}

		it('sends the request through a dispatcher that works', async () => {
			forbidFetch()
			const dispatcher = new ProxyAgent()
			const response = await httpFetch('https://target.invalid/a?b=c', { dispatcher })
			expect(response.headers.get('x-from')).toBe('dispatcher')
			expect(await response.text()).toBe('ok')
			expect(dispatcher.requests).toMatchObject([{ origin: 'https://target.invalid', path: '/a?b=c', method: 'GET' }])
		})

		it.each([
			['a redirect', 302, 'ok'],
			['an answer without a body', 304, '']
		])('survives %s that breaks off', async (_, statusCode, text) => {
			const answer = new Readable({ read() {} })
			const dispatcher = {
				dispatch: () => true,
				request: async ({ path }: { path: string }) =>
					path === '/end'
						? { statusCode: 200, headers: {}, body: Readable.from([Buffer.from('ok')]) }
						: { statusCode, headers: { location: '/end' }, body: answer }
			}
			const response = await httpFetch('https://target.invalid/', { dispatcher })
			expect(await response.text()).toBe(text)
			// without a listener this throws, and in an app nothing could catch it
			expect(() => answer.emit('error', new Error('broken off'))).not.toThrow()
		})

		it('refuses a dispatcher that cannot send anything instead of skipping the proxy', async () => {
			const fetchSpy = forbidFetch()
			await expect(httpFetch('https://target.invalid/', { dispatcher: {} })).rejects.toThrow('skip your proxy')
			expect(fetchSpy).not.toHaveBeenCalled()
		})

		it('uses a proxy installed as the global dispatcher', async () => {
			forbidFetch()
			const dispatcher = new ProxyAgent()
			globals[globalDispatcher] = dispatcher
			await httpFetch('https://target.invalid/')
			expect(dispatcher.requests).toHaveLength(1)
		})

		it('uses plain fetch when no proxy is set', async () => {
			const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok'))
			await httpFetch('https://target.invalid/')
			expect(fetchSpy).toHaveBeenCalledTimes(1)
		})
	})
})

describe('requests that take a Node agent', () => {
	class RefusingAgent extends http.Agent {
		protocol = 'https:'
		hosts: string[] = []
		createConnection(options: { host?: string }): net.Socket {
			this.hosts.push(options.host!)
			throw new Error('reached the agent')
		}
	}

	beforeEach(() => {
		jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('skipped the agent'))
	})

	afterEach(() => {
		jest.restoreAllMocks()
	})

	it.each([
		['fetchLatestBaileysVersion', fetchLatestBaileysVersion, 'raw.githubusercontent.com'],
		['fetchLatestWaWebVersion', fetchLatestWaWebVersion, 'web.whatsapp.com']
	] as const)('%s', async (_, request, host) => {
		const agent = new RefusingAgent()
		const { error, isLatest } = await request({ agent: agent as unknown as HttpRequestOptions['agent'] })
		expect(isLatest).toBe(false)
		expect(String((error as Error).message)).toContain('reached the agent')
		expect(agent.hosts).toEqual([host])
	})
})
