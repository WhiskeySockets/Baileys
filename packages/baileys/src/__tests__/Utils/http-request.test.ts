import { Boom } from '@hapi/boom'
import { jest } from '@jest/globals'
import * as http from 'http'
import * as net from 'net'
import { Readable } from 'stream'
import type { HttpRequestOptions } from '../../Types'
import { fetchLatestBaileysVersion, fetchLatestWaWebVersion } from '../../Utils/generics'
import { discardRawBody, httpFetch, requestWithDispatcher, sanitizedRequestFailure } from '../../Utils/http-request'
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

		it('does not let a drained redirect body error mask the response', async () => {
			let calls = 0
			const dispatcher = {
				dispatch: () => true,
				request: async () => {
					calls++
					if (calls === 1) {
						const body = new Readable({
							read() {
								this.destroy(new Error('drain broke'))
							}
						})
						return { statusCode: 302, headers: { location: 'https://target.invalid/end' }, body }
					}

					return { statusCode: 200, headers: {}, body: Readable.from([Buffer.from('ok')]) }
				}
			}
			const response = await httpFetch('https://target.invalid/start', { dispatcher: dispatcher })
			expect(await response.text()).toBe('ok')
			expect(calls).toBe(2)
		})

		it('does not let a drained null-body error mask the response', async () => {
			const dispatcher = {
				dispatch: () => true,
				request: async () => {
					const body = new Readable({
						read() {
							this.destroy(new Error('drain broke'))
						}
					})
					return { statusCode: 204, headers: {}, body }
				}
			}
			const response = await httpFetch('https://target.invalid/empty', { dispatcher: dispatcher })
			expect(response.status).toBe(204)
			expect(await response.text()).toBe('')
		})

		it('destroys a redirect body instead of draining it, and does not echo a credential-shaped origin', async () => {
			let destroys = 0
			let resumes = 0
			const body = {
				on: () => {},
				destroy: () => {
					destroys++
				},
				resume: () => {
					resumes++
				}
			}
			const dispatcher = {
				dispatch: () => true,
				request: async () => ({
					statusCode: 302,
					headers: { location: 'https://target.invalid/end' },
					body
				})
			}
			const error = await httpFetch('https://auth=secret-token.example.com/start', {
				dispatcher: dispatcher,
				redirect: 'error'
			}).catch(e => e)
			expect(error.message).toBe('Unexpected redirect')
			expect(error.message).not.toContain('secret-token')
			expect(destroys).toBe(1)
			expect(resumes).toBe(0)
		})

		it('does not rethrow a secret-bearing dispatcher getter error', async () => {
			const dispatcher = {
				dispatch: () => true,
				request: async () =>
					Object.defineProperty({ statusCode: 200, body: Readable.from([Buffer.from('ok')]) }, 'headers', {
						get() {
							throw new Error('auth=secret-token')
						}
					})
			}
			const error = await httpFetch('https://target.invalid/', { dispatcher: dispatcher }).catch(e => e)
			expect(error.output.statusCode).toBe(502)
			expect(error.message).not.toContain('secret-token')
		})

		it('refuses a dispatcher whose dispatch getter throws, without echoing it', async () => {
			const dispatcher = Object.defineProperty({}, 'dispatch', {
				get() {
					throw new Error('auth=secret-token')
				}
			})
			const error = await httpFetch('https://target.invalid/', { dispatcher: dispatcher }).catch(e => e)
			expect(error.message).toContain('skip your proxy')
			expect(error.message).not.toContain('secret-token')
		})

		it.each(['statusCode', 'headers', 'body'])(
			'reports a 502 and discards the body when the dispatcher %s getter throws',
			async field => {
				let destroys = 0
				const body = {
					on: () => {},
					destroy: () => {
						destroys++
					},
					resume: () => {}
				}
				const fields: Record<string, unknown> = { statusCode: 200, headers: {}, body }
				Object.defineProperty(fields, field, {
					get() {
						throw new Error('auth=secret-token')
					}
				})
				const dispatcher = {
					dispatch: () => true,
					request: async () => fields
				}

				const error = await httpFetch('https://target.invalid/', { dispatcher: dispatcher }).catch(e => e)

				expect(error.output.statusCode).toBe(502)
				expect(error.message).not.toContain('secret-token')
				// a body getter that throws leaves nothing to discard
				expect(destroys).toBe(field === 'body' ? 0 : 1)
			}
		)

		it('reports a 502 when a redirect leg getter throws, discarding its body', async () => {
			let destroys = 0
			let calls = 0
			const dispatcher = {
				dispatch: () => true,
				request: async () => {
					calls++
					if (calls === 1) {
						return {
							statusCode: 302,
							headers: { location: 'https://target.invalid/end' },
							body: Readable.from([Buffer.from('go')])
						}
					}

					return Object.defineProperty(
						{
							statusCode: 200,
							body: {
								on: () => {},
								destroy: () => {
									destroys++
								},
								resume: () => {}
							}
						},
						'headers',
						{
							get() {
								throw new Error('auth=secret-token')
							}
						}
					)
				}
			}

			const error = await httpFetch('https://target.invalid/start', { dispatcher: dispatcher }).catch(e => e)

			expect(calls).toBe(2)
			expect(error.output.statusCode).toBe(502)
			expect(error.message).not.toContain('secret-token')
			expect(destroys).toBe(1)
		})

		it('uses plain fetch when no proxy is set', async () => {
			const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok'))
			await httpFetch('https://target.invalid/')
			expect(fetchSpy).toHaveBeenCalledTimes(1)
		})
	})

	it.each(['statusCode', 'headers'])('reports a 502 when a Node agent response %s getter throws', async field => {
		forbidFetch()
		class EvilAgent extends http.Agent {
			addRequest(req: http.ClientRequest) {
				const message = new http.IncomingMessage(null as never)
				Object.defineProperty(message, field, {
					get() {
						throw new Error('auth=secret-token')
					}
				})
				queueMicrotask(() => req.emit('response', message))
			}
		}
		const error = await httpFetch('http://target.invalid/', {
			agent: asAgent(new EvilAgent())
		}).catch(e => e)
		expect(error.output.statusCode).toBe(502)
		expect(error.message).not.toContain('secret-token')
	})

	it('refuses a redirect that would replay a stream body', async () => {
		forbidFetch()
		respond = ({ url }, res) => {
			if (url === '/start') {
				res.writeHead(307, { Location: '/end' })
			}

			res.end('done')
		}

		const error = await httpFetch('http://target.invalid/start', {
			agent: asAgent(makeProxyAgent()),
			method: 'POST',
			headers: { 'content-length': '7' },
			body: Readable.from(['payload']) as never
		}).catch(e => e)
		expect(error.output.statusCode).toBe(502)
		expect(seen).toHaveLength(1)
		expect(seen[0]?.body).toBe('payload')
	})

	it('replays a string body across a 307 redirect', async () => {
		forbidFetch()
		respond = ({ url }, res) => {
			if (url === '/start') {
				res.writeHead(307, { Location: '/end' })
			}

			res.end('done')
		}

		const response = await httpFetch('http://target.invalid/start', {
			agent: asAgent(makeProxyAgent()),
			method: 'POST',
			body: 'payload'
		})
		expect(await response.text()).toBe('done')
		expect(seen.map(entry => entry.body)).toEqual(['payload', 'payload'])
	})
	it('keeps HEAD a HEAD across a 303 but drops its body and content headers', async () => {
		forbidFetch()
		respond = ({ url }, res) => {
			if (url === '/start') {
				res.writeHead(303, { Location: '/end' })
			}

			res.end('done')
		}

		const response = await httpFetch('http://target.invalid/start', {
			agent: asAgent(makeProxyAgent()),
			method: 'HEAD',
			headers: { 'content-type': 'text/plain', 'content-length': '7' },
			body: 'payload'
		})
		expect(response.status).toBe(200)
		expect(seen.map(entry => entry.method)).toEqual(['HEAD', 'HEAD'])
		expect(seen.map(entry => entry.body)).toEqual(['payload', ''])
		expect(seen[1]?.headers['content-length']).toBeUndefined()
		expect(seen[1]?.headers['content-type']).toBeUndefined()
	})

	it('drops a stream body across a HEAD 303 instead of replaying it', async () => {
		forbidFetch()
		respond = ({ url }, res) => {
			if (url === '/start') {
				res.writeHead(303, { Location: '/end' })
			}

			res.end('done')
		}

		const response = await httpFetch('http://target.invalid/start', {
			agent: asAgent(makeProxyAgent()),
			method: 'HEAD',
			headers: { 'content-length': '7' },
			body: Readable.from(['payload']) as never
		})
		expect(response.status).toBe(200)
		expect(seen.map(entry => entry.method)).toEqual(['HEAD', 'HEAD'])
		expect(seen.map(entry => entry.body)).toEqual(['payload', ''])
	})

	it.each([
		'http://alice:hunter2value@target.invalid/path',
		'http://alice@target.invalid/path',
		'http://target.invalid:0/path',
		'https://target.invalid:0/path',
		'ftp://target.invalid/path',
		'file:///etc/passwd'
	])('refuses an initial agent URL carrying userinfo, port 0 or another scheme: %s', async url => {
		forbidFetch()
		const agent = makeProxyAgent()

		const error = await httpFetch(url, { agent: asAgent(agent) }).catch(e => e)

		expect(error.output.statusCode).toBe(400)
		expect(error.message).not.toContain('hunter2value')
		expect(agent.hosts).toEqual([])
	})

	it.each(['http://alice:hunter2value@other.invalid/end', 'http://other.invalid:0/end', 'ftp://other.invalid/end'])(
		'refuses a redirect to userinfo, port 0 or another scheme: %s',
		async location => {
			forbidFetch()
			const agent = makeProxyAgent()
			respond = ({ url }, res) => {
				if (url === '/start') {
					res.writeHead(302, { Location: location })
				}

				res.end('done')
			}

			const error = await httpFetch('http://target.invalid/start', { agent: asAgent(agent) }).catch(e => e)

			expect(error.output.statusCode).toBe(400)
			expect(error.message).not.toContain('hunter2value')
			expect(seen).toHaveLength(1)
			expect(seen[0]?.headers.authorization).toBeUndefined()
		}
	)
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
		expect(String((error as Error).message)).toBe('Request failed')
		expect(agent.hosts).toEqual([host])
	})
})

describe('discardRawBody shapes', () => {
	it('cancels a cancel-only body', async () => {
		let cancels = 0
		discardRawBody({
			cancel: async () => {
				cancels++
			}
		})
		await new Promise(resolve => setTimeout(resolve, 10))
		expect(cancels).toBe(1)
	})

	it('falls through a destroy that does not close to the iterator', async () => {
		let returns = 0
		discardRawBody({
			destroy: () => {},
			destroyed: false,
			[Symbol.asyncIterator]: () => ({
				next: async () => ({ done: true, value: undefined }),
				return: async () => {
					returns++
					return { done: true, value: undefined }
				}
			})
		})
		await new Promise(resolve => setTimeout(resolve, 10))
		expect(returns).toBe(1)
	})

	it('falls through a throwing destroy to cancel', async () => {
		let cancels = 0
		discardRawBody({
			destroy: () => {
				throw new Error('destroy boom')
			},
			cancel: async () => {
				cancels++
			}
		})
		await new Promise(resolve => setTimeout(resolve, 10))
		expect(cancels).toBe(1)
	})
})

describe('httpFetch manual-path construction guards', () => {
	const agent = () => new http.Agent()

	it('refuses an invalid userinfo URL without echoing it', async () => {
		const error = await httpFetch('https://user:secret-token@exa mple.com/', {
			agent: agent() as never
		}).catch(e => e)

		expect(error).toBeInstanceOf(Boom)
		expect(error.output.statusCode).toBe(400)
		expect(JSON.stringify(error)).not.toContain('secret-token')
	})

	it('refuses an invalid header name as a Boom, not raw', async () => {
		const error = await httpFetch('http://target.invalid/', {
			agent: agent() as never,
			headers: { 'bad header': 'x' }
		}).catch(e => e)

		expect(error).toBeInstanceOf(Boom)
		expect(error.output.statusCode).toBe(400)
	})

	it('refuses a non-string method as a Boom, not raw', async () => {
		const error = await httpFetch('http://target.invalid/', {
			agent: agent() as never,
			method: 42 as never
		}).catch(e => e)

		expect(error).toBeInstanceOf(Boom)
		expect(error.output.statusCode).toBe(400)
	})

	it('refuses userinfo on the native fetch path before fetch is called', async () => {
		const fetchSpy = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('fetch called'))
		const error = await httpFetch('https://user:secret-token@example.com/').catch(e => e)

		expect(error).toBeInstanceOf(Boom)
		expect(error.output.statusCode).toBe(400)
		expect(error.message).not.toContain('secret-token')
		expect(fetchSpy).not.toHaveBeenCalled()
	})

	it('refuses an empty-label host on the native fetch path', async () => {
		const fetchSpy = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('fetch called'))
		const error = await httpFetch('https://example..com/').catch(e => e)

		expect(error).toBeInstanceOf(Boom)
		expect(error.output.statusCode).toBe(400)
		expect(fetchSpy).not.toHaveBeenCalled()
	})

	it('maps a throwing agent addRequest getter to a Boom, not raw', async () => {
		const agent = {}
		Object.defineProperty(agent, 'addRequest', {
			get: () => {
				throw new Error('agent boom secret-token')
			}
		})
		const error = await httpFetch('http://target.invalid/', { agent: agent as never }).catch(e => e)

		expect(error).toBeInstanceOf(Boom)
		expect(error.output.statusCode).toBe(400)
		expect(error.message).not.toContain('secret-token')
	})

	it('maps a throwing header value getter to a Boom, not raw', async () => {
		const headers = {}
		Object.defineProperty(headers, 'x-test', {
			enumerable: true,
			get: () => {
				throw new Error('header boom secret-token')
			}
		})
		const error = await httpFetch('http://target.invalid/', {
			agent: agent() as never,
			headers: headers as never
		}).catch(e => e)

		expect(error).toBeInstanceOf(Boom)
		expect(error.output.statusCode).toBe(400)
		expect(error.message).not.toContain('secret-token')
	})

	it('refuses an invalid method token without echoing it', async () => {
		const error = await httpFetch('http://target.invalid/', {
			agent: agent() as never,
			method: 'BAD METHOD secret-token'
		}).catch(e => e)

		expect(error).toBeInstanceOf(Boom)
		expect(error.output.statusCode).toBe(400)
		expect(error.message).not.toContain('secret-token')
	})

	it.each([
		{ method: 'trace' },
		{ method: '' },
		{ signal: 'secret-token' },
		{ signal: { aborted: false } },
		{ redirect: 'bogus-secret' },
		{ redirect: 42 },
		{ redirect: null }
	])('refuses invalid manual request options %j without echoing them', async options => {
		const error = await httpFetch('http://target.invalid/', {
			agent: agent() as never,
			...options
		} as never).catch(e => e)
		expect(error).toBeInstanceOf(Boom)
		expect(error.output.statusCode).toBe(400)
		expect(error.message).not.toContain('secret')
	})

	it.each(['GET', 'get'])('refuses a %s request with a body on the manual path', async method => {
		const error = await httpFetch('http://target.invalid/', {
			agent: agent() as never,
			method,
			body: 'payload'
		} as never).catch(e => e)
		expect(error).toBeInstanceOf(Boom)
		expect(error.output.statusCode).toBe(400)
	})

	it('sanitizes an asynchronous agent failure instead of rejecting raw', async () => {
		const failingAgent = new http.Agent()
		failingAgent.createConnection = (() => {
			const socket = new net.Socket()
			process.nextTick(() => {
				const failure = new Error('connect failed for secret-token') as Error & { code?: string }
				failure.code = 'ECONNREFUSED'
				socket.destroy(failure)
			})
			return socket
		}) as never
		const error = await httpFetch('http://target.invalid/', { agent: failingAgent as never }).catch(e => e)
		expect(error).toBeInstanceOf(Boom)
		expect(error.output.statusCode).toBe(502)
		expect(error.message).not.toContain('secret-token')
		expect(error.data?.code ?? error.code).toBe('ECONNREFUSED')
	})
})

describe('httpFetch native-path option snapshots', () => {
	pretendRuntime(undefined)

	it('does not let a dispatcher getter swap the transport after the path was chosen', async () => {
		const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok'))
		let dispatcherReads = 0
		const options: Record<string, unknown> = { method: 'GET' }
		Object.defineProperty(options, 'dispatcher', {
			enumerable: true,
			get: () => {
				dispatcherReads++
				return dispatcherReads === 1 ? undefined : { dispatch: () => true }
			}
		})
		try {
			const response = await httpFetch('http://target.invalid/', options as never)

			expect(await response.text()).toBe('ok')
			expect(dispatcherReads).toBe(1)
			expect((fetchSpy.mock.calls[0]![1] as HttpRequestOptions).dispatcher).toBeUndefined()
		} finally {
			fetchSpy.mockRestore()
		}
	})

	it('never reads an option fetch does not use, even a throwing one', async () => {
		const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok'))
		const options: Record<string, unknown> = { method: 'POST', body: 'payload' }
		Object.defineProperty(options, 'unusedOption', {
			enumerable: true,
			get: () => {
				throw new Error('unused boom secret-token')
			}
		})
		try {
			const response = await httpFetch('http://target.invalid/', options as never)

			expect(await response.text()).toBe('ok')
			expect(fetchSpy.mock.calls[0]![1]).toMatchObject({ method: 'POST', body: 'payload' })
		} finally {
			fetchSpy.mockRestore()
		}
	})
})

describe('sanitizedRequestFailure symbol marks', () => {
	it('keeps a known classification mark and drops a foreign symbol secret', () => {
		const mark = Symbol('nonRetryableUploadError')
		const foreign = Symbol('foreignSecret')
		const sameDescriptionSecret = Symbol('classifiedUploadFailure')
		const failure = new Error('transport failed secret-token')
		Object.defineProperty(failure, mark, { value: true })
		Object.defineProperty(failure, foreign, { value: 'secret-token' })
		Object.defineProperty(failure, sameDescriptionSecret, { value: 'secret-token' })

		const sanitized = sanitizedRequestFailure(failure)

		expect((sanitized as unknown as Record<symbol, unknown>)[mark]).toBe(true)
		expect(foreign in sanitized).toBe(false)
		expect(sameDescriptionSecret in sanitized).toBe(false)
		expect(JSON.stringify(sanitized)).not.toContain('secret-token')
	})
})

describe('requestWithDispatcher preserveFailure snapshot', () => {
	it('sanitizes the transport failure when preserveFailure throws on a second read', async () => {
		const dispatcher = {
			dispatch: () => true,
			request: async () => {
				throw new Error('dispatcher failed secret-token')
			}
		}
		let preserveReads = 0
		const request: Record<string, unknown> = { method: 'GET', headers: {} }
		Object.defineProperty(request, 'preserveFailure', {
			enumerable: true,
			get: () => {
				preserveReads++
				if (preserveReads > 1) {
					throw new Error('preserve boom secret-token')
				}

				return undefined
			}
		})

		const error = await requestWithDispatcher(new URL('http://target.invalid/'), dispatcher, request as never).catch(
			e => e
		)

		expect(error).toBeInstanceOf(Boom)
		expect(error.output.statusCode).toBe(502)
		expect(error.message).not.toContain('secret-token')
		expect(preserveReads).toBe(1)
	})
})
