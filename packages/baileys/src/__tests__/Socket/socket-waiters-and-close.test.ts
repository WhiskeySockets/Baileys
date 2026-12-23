import { Boom } from '@hapi/boom'
import { jest } from '@jest/globals'
import { AbstractSocketClient } from '../../Socket/Client/types'
import { type BinaryNode, decodeBinaryNode } from '../../WABinary'

class FakeSocketClient extends AbstractSocketClient {
	state: 'none' | 'connecting' | 'open' | 'closed' = 'none'
	failNextSend?: Error
	onSentNode?: (node: BinaryNode, cb?: (err?: Error) => void) => boolean

	get isOpen() {
		return this.state === 'open'
	}
	get isClosed() {
		return this.state === 'none' || this.state === 'closed'
	}
	get isClosing() {
		return false
	}
	get isConnecting() {
		return this.state === 'connecting'
	}
	connect() {
		this.state = 'connecting'
	}
	async close() {
		if (this.state === 'closed' || this.state === 'none') return
		this.state = 'closed'
		this.emit('close')
	}
	send(data: Uint8Array | string, cb?: (err?: Error) => void) {
		if (this.failNextSend) {
			const err = this.failNextSend
			this.failNextSend = undefined
			cb?.(err)
			return false
		}

		if (typeof data !== 'string') {
			void decodeBinaryNode(Buffer.from(data))
				.then(node => {
					if (this.onSentNode?.(node, cb)) return
					cb?.()
				})
				.catch(() => cb?.())
			return true
		}

		cb?.()
		return true
	}
}

jest.unstable_mockModule('../../Utils/noise-handler', () => ({
	verifyNoiseCertificateChain: () => {},
	makeNoiseHandler: () => ({
		encodeFrame: (data: Uint8Array) => data,
		encrypt: (data: Uint8Array) => data,
		processHandshake: () => new Uint8Array(),
		finishInit: async () => {},
		decodeFrame: async () => {}
	})
}))

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeSocket } = await import('../../Socket/socket')
const { DisconnectReason } = await import('../../Types')
const { makeSession } = await import('../TestUtils/session')

const raceTimeout = <T>(p: Promise<T>, ms = 300) =>
	Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`stalled past ${ms}ms`)), ms))])

describe('socket waiters and close lifecycle', () => {
	it('rejects waitForSocketOpen when end() closes a connecting socket', async () => {
		const { state, clear } = await makeSession()
		const sock = makeSocket({ ...DEFAULT_CONNECTION_CONFIG, auth: state })
		try {
			const waiting = sock.waitForSocketOpen()
			void sock.end(undefined)
			await expect(raceTimeout(waiting)).rejects.toMatchObject({
				output: { statusCode: DisconnectReason.connectionClosed }
			})
		} finally {
			await sock.destroy()
			await clear()
		}
	})

	it('rejects an in-flight query without a timeout when end() runs', async () => {
		const { state, clear } = await makeSession()
		const sock = makeSocket({
			...DEFAULT_CONNECTION_CONFIG,
			auth: state,
			defaultQueryTimeoutMs: undefined
		})
		const ws = sock.ws as unknown as FakeSocketClient
		ws.state = 'open'
		try {
			const pending = sock.query({
				tag: 'iq',
				attrs: { id: 'no-timeout-q', to: 's.whatsapp.net', type: 'get', xmlns: 'w:p' }
			})
			await new Promise(resolve => setTimeout(resolve, 10))
			void sock.end(undefined)
			await expect(raceTimeout(pending)).rejects.toMatchObject({
				output: { statusCode: DisconnectReason.connectionClosed }
			})
		} finally {
			await sock.destroy()
			await clear()
		}
	})

	it('cleans up inFlightQueryTags and ws listeners when query sendNode fails', async () => {
		const { state, clear } = await makeSession()
		const sock = makeSocket({
			...DEFAULT_CONNECTION_CONFIG,
			auth: state,
			defaultQueryTimeoutMs: undefined
		})
		const ws = sock.ws as unknown as FakeSocketClient
		ws.state = 'open'
		try {
			const baseCloseListeners = ws.listenerCount('close')
			ws.failNextSend = new Error('write EPIPE')
			await expect(
				sock.query({
					tag: 'iq',
					attrs: { id: 'reuse-tag-1', to: 's.whatsapp.net', type: 'get', xmlns: 'w:p' }
				})
			).rejects.toThrow('write EPIPE')

			expect(ws.listenerCount('TAG:reuse-tag-1')).toBe(0)
			expect(ws.listenerCount('close')).toBe(baseCloseListeners)

			// Reusing the same tag must not throw 409 duplicate in-flight query tag
			ws.onSentNode = (node, cb) => {
				cb?.()
				queueMicrotask(() => {
					ws.emit(`TAG:${node.attrs.id}`, { tag: 'iq', attrs: { id: node.attrs.id!, type: 'result' } })
				})
				return true
			}

			const reply = await raceTimeout(
				sock.query({
					tag: 'iq',
					attrs: { id: 'reuse-tag-1', to: 's.whatsapp.net', type: 'get', xmlns: 'w:p' }
				})
			)
			expect(reply.attrs.type).toBe('result')
		} finally {
			await sock.destroy()
			await clear()
		}
	})

	it('frees the id of a failed query before reporting the failure', async () => {
		const { state, clear } = await makeSession()
		const sock = makeSocket({ ...DEFAULT_CONNECTION_CONFIG, auth: state })
		const ws = sock.ws as unknown as FakeSocketClient
		ws.state = 'open'
		const send = () =>
			sock.query({ tag: 'iq', attrs: { id: 'same-id', to: 's.whatsapp.net', type: 'get', xmlns: 'w:p' } })
		try {
			ws.failNextSend = new Error('write EPIPE')
			const retried = send().catch(() => {
				ws.failNextSend = new Error('second failure')
				return send()
			})
			await expect(raceTimeout(retried)).rejects.toThrow('second failure')
		} finally {
			await sock.destroy()
			await clear()
		}
	})

	it('reports a lost connection to a waiting query as such, not as a timeout', async () => {
		const { state, clear } = await makeSession()
		const sock = makeSocket({ ...DEFAULT_CONNECTION_CONFIG, auth: state })
		const ws = sock.ws as unknown as FakeSocketClient
		ws.state = 'open'
		const lost = new Boom('Connection was lost', { statusCode: DisconnectReason.connectionLost })
		try {
			const waiting = sock.waitForMessage('lost-tag')
			void sock.end(lost)
			await expect(raceTimeout(waiting)).rejects.toBe(lost)
		} finally {
			await sock.destroy()
			await clear()
		}
	})

	it('rejects waitForMessage at once after end() without leaking listeners', async () => {
		const { state, clear } = await makeSession()
		const sock = makeSocket({ ...DEFAULT_CONNECTION_CONFIG, auth: state, defaultQueryTimeoutMs: undefined })
		const ws = sock.ws as unknown as FakeSocketClient
		try {
			await sock.end(undefined)
			await expect(raceTimeout(sock.waitForMessage('closed-tag'))).rejects.toMatchObject({
				output: { statusCode: DisconnectReason.connectionClosed }
			})
			expect(ws.listenerCount('TAG:closed-tag')).toBe(0)
		} finally {
			await sock.destroy()
			await clear()
		}
	})

	it('lets waitForMessage start before a manual connect()', async () => {
		const { state, clear } = await makeSession()
		const sock = makeSocket({ ...DEFAULT_CONNECTION_CONFIG, auth: state, autoConnect: false })
		const ws = sock.ws as unknown as FakeSocketClient
		try {
			const waiting = sock.waitForMessage('early-tag')
			void sock.connect().catch(() => {})
			ws.state = 'open'
			const answer = { tag: 'iq', attrs: { id: 'early-tag' } }
			ws.emit('TAG:early-tag', answer)
			await expect(raceTimeout(waiting)).resolves.toBe(answer)
		} finally {
			await sock.destroy()
			await clear()
		}
	})

	it('does not let a stale CB:success mark a destroyed or newer connection open', async () => {
		const { state, clear } = await makeSession()
		state.creds.me = { id: '15550000001:1@s.whatsapp.net', name: 'Test' }
		const sock = makeSocket({
			...DEFAULT_CONNECTION_CONFIG,
			auth: state,
			autoConnect: false,
			reconnect: false,
			defaultQueryTimeoutMs: 5000
		})
		const ws = sock.ws as unknown as FakeSocketClient
		const openEvents: number[] = []
		sock.ev.on('connection.update', u => {
			if (u.connection === 'open') openEvents.push(Date.now())
		})

		try {
			// Connection 1 connects, starts CB:success (which blocks on pre-key count query)
			void sock.connect().catch(() => {})
			ws.state = 'open'
			let firstCountId: string | undefined
			ws.onSentNode = (node, cb) => {
				cb?.()
				if (node.tag === 'iq' && node.attrs.xmlns === 'encrypt') {
					firstCountId = node.attrs.id
				}

				return true
			}

			ws.emit('CB:success', { tag: 'success', attrs: {} })
			await new Promise(resolve => setTimeout(resolve, 20))
			expect(firstCountId).toBeDefined()

			// Connection 1 disconnects and connection 2 starts (still connecting, NOT logged in yet)
			await sock.disconnect()
			const connect2 = sock.connect()
			connect2.catch(() => {})
			await new Promise(resolve => setTimeout(resolve, 30))

			// Connection 2 must still be connecting, NOT falsely marked open by connection 1's stale CB:success
			expect(sock.getStatus()).toBe('connecting')
			expect(openEvents).toHaveLength(0)
		} finally {
			await sock.destroy()
			await clear()
		}
	})

	it('does not cache an invalid media connection', async () => {
		const { state, clear } = await makeSession()
		const sock = makeSocket({ ...DEFAULT_CONNECTION_CONFIG, auth: state, autoConnect: false })
		const ws = sock.ws as unknown as FakeSocketClient
		ws.state = 'open'
		let calls = 0
		ws.onSentNode = (node, cb) => {
			cb?.()
			calls++
			const content =
				calls === 1
					? [{ tag: 'media_conn', attrs: { ttl: '60' }, content: [] }]
					: [
							{
								tag: 'media_conn',
								attrs: { auth: 'auth', ttl: '60' },
								content: [{ tag: 'host', attrs: { hostname: 'one.example.com', maxContentLengthBytes: '1024' } }]
							}
						]
			queueMicrotask(() => {
				ws.emit(`TAG:${node.attrs.id}`, { tag: 'iq', attrs: { id: node.attrs.id!, type: 'result' }, content })
			})
			return true
		}

		try {
			await expect(raceTimeout(sock.refreshMediaConn())).rejects.toMatchObject({ output: { statusCode: 502 } })
			const conn = await raceTimeout(sock.refreshMediaConn())
			expect(conn.auth).toBe('auth')
			expect(conn.hosts[0]?.hostname).toBe('one.example.com')
			expect(calls).toBe(2)
		} finally {
			await sock.destroy()
			await clear()
		}
	})

	it.each([
		['a missing media_conn node', []],
		['a zero ttl', [{ tag: 'media_conn', attrs: { auth: 'auth', ttl: '0' }, content: [] }]],
		['a non-numeric ttl', [{ tag: 'media_conn', attrs: { auth: 'auth', ttl: 'abc' }, content: [] }]]
	])('rejects a media connection with %s', async (_name, content) => {
		const { state, clear } = await makeSession()
		const sock = makeSocket({ ...DEFAULT_CONNECTION_CONFIG, auth: state, autoConnect: false })
		const ws = sock.ws as unknown as FakeSocketClient
		ws.state = 'open'
		ws.onSentNode = (node, cb) => {
			cb?.()
			queueMicrotask(() => {
				ws.emit(`TAG:${node.attrs.id}`, { tag: 'iq', attrs: { id: node.attrs.id!, type: 'result' }, content })
			})
			return true
		}

		try {
			await expect(raceTimeout(sock.refreshMediaConn())).rejects.toMatchObject({ output: { statusCode: 502 } })
		} finally {
			await sock.destroy()
			await clear()
		}
	})

	it('drops hostname-less hosts from a media connection', async () => {
		const { state, clear } = await makeSession()
		const sock = makeSocket({ ...DEFAULT_CONNECTION_CONFIG, auth: state, autoConnect: false })
		const ws = sock.ws as unknown as FakeSocketClient
		ws.state = 'open'
		ws.onSentNode = (node, cb) => {
			cb?.()
			queueMicrotask(() => {
				ws.emit(`TAG:${node.attrs.id}`, {
					tag: 'iq',
					attrs: { id: node.attrs.id!, type: 'result' },
					content: [
						{
							tag: 'media_conn',
							attrs: { auth: 'auth', ttl: '60' },
							content: [
								{ tag: 'host', attrs: { maxContentLengthBytes: '1024' } },
								{ tag: 'host', attrs: { hostname: 'one.example.com', maxContentLengthBytes: '1024' } }
							]
						}
					]
				})
			})
			return true
		}

		try {
			const conn = await raceTimeout(sock.refreshMediaConn())
			expect(conn.hosts.map(host => host.hostname)).toEqual(['one.example.com'])
		} finally {
			await sock.destroy()
			await clear()
		}
	})

	it('keeps a fetched media connection when the debug logger throws', async () => {
		const { state, clear } = await makeSession()
		const logger = {
			level: 'silent',
			child: () => logger,
			trace: () => {},
			debug: (...args: unknown[]) => {
				if (args[args.length - 1] === 'fetched media conn') {
					throw new Error('logger exploded')
				}
			},
			info: () => {},
			warn: () => {},
			error: () => {}
		}
		const sock = makeSocket({ ...DEFAULT_CONNECTION_CONFIG, auth: state, autoConnect: false, logger })
		const ws = sock.ws as unknown as FakeSocketClient
		ws.state = 'open'
		let calls = 0
		ws.onSentNode = (node, cb) => {
			cb?.()
			calls++
			queueMicrotask(() => {
				ws.emit(`TAG:${node.attrs.id}`, {
					tag: 'iq',
					attrs: { id: node.attrs.id!, type: 'result' },
					content: [
						{
							tag: 'media_conn',
							attrs: { auth: 'auth', ttl: '60' },
							content: [{ tag: 'host', attrs: { hostname: 'one.example.com', maxContentLengthBytes: '1024' } }]
						}
					]
				})
			})
			return true
		}

		try {
			const conn = await raceTimeout(sock.refreshMediaConn())
			expect(conn.auth).toBe('auth')
			expect(sock.getMediaHost()).toBe('one.example.com')
			await raceTimeout(sock.refreshMediaConn())
			expect(calls).toBe(1)
		} finally {
			await sock.destroy()
			await clear()
		}
	})

	it('adopts only a valid public media host from the server list', async () => {
		const { state, clear } = await makeSession()
		const sock = makeSocket({ ...DEFAULT_CONNECTION_CONFIG, auth: state, autoConnect: false })
		const ws = sock.ws as unknown as FakeSocketClient
		ws.state = 'open'
		ws.onSentNode = (node, cb) => {
			cb?.()
			queueMicrotask(() => {
				ws.emit(`TAG:${node.attrs.id}`, {
					tag: 'iq',
					attrs: { id: node.attrs.id!, type: 'result' },
					content: [
						{
							tag: 'media_conn',
							attrs: { auth: 'auth', ttl: '60' },
							content: [
								{ tag: 'host', attrs: { hostname: 'user@evil.example', maxContentLengthBytes: '1024' } },
								{ tag: 'host', attrs: { hostname: '127.0.0.1', maxContentLengthBytes: '1024' } },
								{ tag: 'host', attrs: { hostname: 'MMG.WhatsApp.Net.', maxContentLengthBytes: '1024' } }
							]
						}
					]
				})
			})
			return true
		}

		try {
			await raceTimeout(sock.refreshMediaConn())
			expect(sock.getMediaHost()).toBe('mmg.whatsapp.net')
		} finally {
			await sock.destroy()
			await clear()
		}
	})

	it('clears a failed media connection slot even when the warn logger throws', async () => {
		const { state, clear } = await makeSession()
		const warnObjects: unknown[] = []
		const logger = {
			level: 'silent',
			child: () => logger,
			trace: () => {},
			debug: () => {},
			info: () => {},
			warn: (...args: unknown[]) => {
				warnObjects.push(args[0])
				if (String(args[args.length - 1]).startsWith('previous media_conn fetch failed')) {
					throw new Error('logger exploded')
				}
			},
			error: () => {}
		}
		const sock = makeSocket({ ...DEFAULT_CONNECTION_CONFIG, auth: state, autoConnect: false, logger })
		const ws = sock.ws as unknown as FakeSocketClient
		ws.state = 'open'
		let calls = 0
		ws.onSentNode = (node, cb) => {
			cb?.()
			calls++
			const content =
				calls === 1
					? [{ tag: 'media_conn', attrs: { ttl: '60' }, content: [] }]
					: [
							{
								tag: 'media_conn',
								attrs: { auth: 'auth', ttl: '60' },
								content: [{ tag: 'host', attrs: { hostname: 'one.example.com', maxContentLengthBytes: '1024' } }]
							}
						]
			queueMicrotask(() => {
				ws.emit(`TAG:${node.attrs.id}`, { tag: 'iq', attrs: { id: node.attrs.id!, type: 'result' }, content })
			})
			return true
		}

		try {
			await expect(raceTimeout(sock.refreshMediaConn())).rejects.toMatchObject({ output: { statusCode: 502 } })
			const conn = await raceTimeout(sock.refreshMediaConn())
			expect(conn.auth).toBe('auth')
			expect(calls).toBe(2)
			const previous = warnObjects.find(
				(obj): obj is { errorStatus?: number } => !!obj && typeof obj === 'object' && 'errorStatus' in obj
			)
			expect(previous?.errorStatus).toBe(502)
			expect(previous).not.toHaveProperty('err')
		} finally {
			await sock.destroy()
			await clear()
		}
	})
})
