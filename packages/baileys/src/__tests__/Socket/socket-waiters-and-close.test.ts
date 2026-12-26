import { Boom } from '@hapi/boom'
import { jest } from '@jest/globals'
import P from 'pino'
import { AbstractSocketClient } from '../../Socket/Client/types'
import { type BinaryNode, decodeBinaryNode } from '../../WABinary'

class FakeSocketClient extends AbstractSocketClient {
	state: 'none' | 'connecting' | 'open' | 'closed' = 'none'
	failNextSend?: Error
	throwNextSend?: Error
	hangNextSend = false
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
		if (this.throwNextSend) {
			const err = this.throwNextSend
			this.throwNextSend = undefined
			throw err
		}

		if (this.hangNextSend) {
			this.hangNextSend = false
			return true
		}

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

	describe('waiting for an answer', () => {
		const makeOpenSocket = async (config: { defaultQueryTimeoutMs?: number; connectTimeoutMs?: number } = {}) => {
			const { state, clear } = await makeSession()
			const logger = P({ level: 'silent' })
			const warn = jest.spyOn(logger, 'warn')
			const sock = makeSocket({ ...DEFAULT_CONNECTION_CONFIG, ...config, auth: state, autoConnect: false, logger })
			const ws = sock.ws as unknown as FakeSocketClient
			ws.state = 'open'
			return {
				sock,
				ws,
				warn,
				teardown: async () => {
					await sock.destroy()
					await clear()
				}
			}
		}

		const get = (id: string): BinaryNode => ({ tag: 'iq', attrs: { id, to: 's.whatsapp.net', type: 'get' } })

		it('names the function that asked in the stack of a timeout', async () => {
			const { sock, ws, teardown } = await makeOpenSocket()
			try {
				// Bun leaves the names of arrow functions out of a stack
				async function askFromTheBot() {
					return await sock.query(get('slow-1'), 20)
				}

				async function waitInTheBot() {
					return await sock.waitForMessage('slow-2', 20)
				}

				for (const ask of [askFromTheBot, waitInTheBot]) {
					const error = await ask().catch((err: Boom) => err)
					expect(error).toMatchObject({ output: { statusCode: DisconnectReason.timedOut }, data: { timeoutMs: 20 } })
					expect((error as Boom).stack).toContain(ask.name)
				}

				expect(ws.listenerCount('TAG:slow-1') + ws.listenerCount('TAG:slow-2')).toBe(0)
			} finally {
				await teardown()
			}
		})

		it('ends with the connection, even while the query is still being sent', async () => {
			const { sock, ws, teardown } = await makeOpenSocket({ defaultQueryTimeoutMs: undefined, connectTimeoutMs: 200 })
			try {
				ws.hangNextSend = true
				const sending = sock.query(get('hanging'))
				const waiting = sock.waitForMessage('only-waiting')
				ws.state = 'closed'
				ws.emit('close', 1006)
				const closed = { status: 'rejected', reason: { output: { statusCode: DisconnectReason.connectionClosed } } }
				const results = await Promise.allSettled([sending, waiting].map(pending => raceTimeout(pending)))
				expect(results).toMatchObject([closed, closed])
			} finally {
				await teardown()
			}
		})

		it('times out while the query is still being sent', async () => {
			const { sock, ws, teardown } = await makeOpenSocket({ connectTimeoutMs: 200 })
			try {
				ws.hangNextSend = true
				await expect(raceTimeout(sock.query(get('hanging'), 20))).rejects.toMatchObject({
					message: 'Timed out waiting for response to query hanging'
				})
			} finally {
				await teardown()
			}
		})

		it('takes an answer that comes before the query is reported as sent, and the first of two', async () => {
			const { sock, ws, warn, teardown } = await makeOpenSocket()
			try {
				const answers = ['first', 'second'].map(type => ({ tag: 'iq', attrs: { id: 'fast', type } }))
				ws.onSentNode = (_node, cb) => {
					for (const answer of answers) ws.emit('TAG:fast', answer)
					setTimeout(() => cb?.(), 5)
					return true
				}

				await expect(raceTimeout(sock.query(get('fast')))).resolves.toBe(answers[0])
				expect(warn).toHaveBeenCalledWith({ msgId: 'fast' }, expect.stringContaining('duplicate response'))
			} finally {
				await teardown()
			}
		})

		it('takes an answer that a bot emits on the socket by hand', async () => {
			const { sock, ws, teardown } = await makeOpenSocket()
			try {
				const answer = get('by-hand')
				for (const ask of [() => sock.query(get('by-hand')), () => sock.waitForMessage('by-hand')]) {
					const pending = ask()
					expect(ws.emit('TAG:by-hand', answer)).toBe(true)
					await expect(raceTimeout(pending)).resolves.toBe(answer)
				}
			} finally {
				await teardown()
			}
		})

		it('refuses an ID that is in use without disturbing the first', async () => {
			const { sock, ws, teardown } = await makeOpenSocket()
			try {
				const first = sock.query(get('shared'))
				const refused = { status: 'rejected', reason: { output: { statusCode: 409 } } }
				const results = await Promise.allSettled([sock.query(get('shared')), sock.waitForMessage('shared')])
				expect(results).toMatchObject([refused, refused])

				const answer = get('shared')
				ws.emit('TAG:shared', answer)
				await expect(raceTimeout(first)).resolves.toBe(answer)
				expect(ws.listenerCount('TAG:shared')).toBe(0)
			} finally {
				await teardown()
			}
		})

		it('leaves the ID free when a hook of the bot stops the wait from starting', async () => {
			const { sock, ws, teardown } = await makeOpenSocket()
			try {
				const hook = () => {
					throw new Error('hook failed')
				}

				ws.on('newListener', hook)
				await expect(raceTimeout(sock.waitForMessage('hooked'))).rejects.toThrow('hook failed')
				ws.off('newListener', hook)

				const waiting = sock.waitForMessage('hooked')
				const answer = get('hooked')
				ws.emit('TAG:hooked', answer)
				await expect(raceTimeout(waiting)).resolves.toBe(answer)
			} finally {
				await teardown()
			}
		})

		it('has the ID already while a hook of the bot runs', async () => {
			const { sock, ws, teardown } = await makeOpenSocket()
			try {
				let second: Promise<unknown> | undefined
				ws.once('newListener', () => {
					second = sock.waitForMessage('hooked').catch(err => err.output.statusCode)
				})
				const first = sock.waitForMessage('hooked')
				const answer = get('hooked')
				ws.emit('TAG:hooked', answer)
				await expect(raceTimeout(first)).resolves.toBe(answer)
				await expect(raceTimeout(second!)).resolves.toBe(409)
			} finally {
				await teardown()
			}
		})

		it.each([false, true])('ends when a hook of the bot ends the socket (and throws: %s)', async throws => {
			const { sock, ws, teardown } = await makeOpenSocket()
			try {
				let ended: Promise<void> | undefined
				ws.once('newListener', () => {
					ended = sock.end(undefined)
					if (throws) throw new Error('hook failed')
				})
				await expect(raceTimeout(sock.waitForMessage('hooked'))).rejects.toThrow('Connection Closed')
				await ended
				expect(ws.listenerCount('TAG:hooked')).toBe(0)
			} finally {
				await teardown()
			}
		})
	})

	it.each([
		['destroy', 'Socket destroyed'],
		['disconnect', 'Disconnected'],
		['end', 'Connection Closed']
	] as const)('ends a waitForMessage from before connect() with %s()', async (method, message) => {
		const { state, clear } = await makeSession()
		const sock = makeSocket({ ...DEFAULT_CONNECTION_CONFIG, auth: state, autoConnect: false })
		try {
			const failure = raceTimeout(sock.waitForMessage('early-tag')).catch(err => err)
			await sock[method](undefined)
			expect(await failure).toMatchObject({ message, output: { statusCode: 428 } })
			expect(sock.ws.listenerCount('TAG:early-tag')).toBe(0)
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

	it('opens the connection without waiting for the check of the keys on the server', async () => {
		const { state, clear } = await makeSession()
		state.creds.me = { id: '15550000001:1@s.whatsapp.net', name: 'Test' }
		const sock = makeSocket({ ...DEFAULT_CONNECTION_CONFIG, auth: state, autoConnect: false, reconnect: false })
		const ws = sock.ws as unknown as FakeSocketClient
		const steps: string[] = []
		sock.ev.on('connection.update', ({ connection }) => {
			if (connection === 'open') steps.push('open')
		})
		try {
			const connected = sock.connect()
			ws.state = 'open'
			ws.onSentNode = (node, cb) => {
				cb?.()
				const [request] = Array.isArray(node.content) ? node.content : []
				if (request?.tag === 'digest') {
					// never answered
					steps.push('digest')
				} else if (node.tag === 'iq') {
					const content = request?.tag === 'count' ? [{ tag: 'count', attrs: { value: '812' } }] : []
					ws.emit(`TAG:${node.attrs.id}`, { tag: 'iq', attrs: { id: node.attrs.id!, type: 'result' }, content })
				}

				return true
			}

			ws.emit('CB:success', { tag: 'success', attrs: {} })
			await raceTimeout(connected)
			for (const deadline = Date.now() + 4000; steps.length < 2 && Date.now() < deadline; ) {
				await new Promise(resolve => setTimeout(resolve, 5))
			}

			expect(steps).toEqual(['open', 'digest'])
		} finally {
			await sock.destroy()
			await clear()
		}
	})

	describe('sendRawMessage direct timer', () => {
		it('resolves without formatting a stack trace and clears the timeout timer', async () => {
			const { state, clear } = await makeSession()
			const sock = makeSocket({
				...DEFAULT_CONNECTION_CONFIG,
				auth: state,
				autoConnect: false,
				connectTimeoutMs: 500
			})
			const ws = sock.ws as unknown as FakeSocketClient
			ws.state = 'open'
			const clearTimeoutSpy = jest.spyOn(globalThis, 'clearTimeout')
			const prevPrepare = Error.prepareStackTrace
			let formats = 0
			Error.prepareStackTrace = (err, sites) => {
				formats++
				return prevPrepare
					? prevPrepare(err, sites)
					: `${err.name}: ${err.message}\n${sites.map(s => `    at ${s}`).join('\n')}`
			}

			try {
				// Force an async callback so the timer is armed and must be cleared on completion
				ws.send = (_data, cb) => {
					setImmediate(() => cb?.())
					return true
				}

				await sock.sendRawMessage(Buffer.from([0, 1, 2]))
				expect(formats).toBe(0)
				expect(clearTimeoutSpy).toHaveBeenCalled()
			} finally {
				Error.prepareStackTrace = prevPrepare
				clearTimeoutSpy.mockRestore()
				await sock.destroy()
				await clear()
			}
		})

		it('rejects with Boom 428 when the socket is not open', async () => {
			const { state, clear } = await makeSession()
			const sock = makeSocket({ ...DEFAULT_CONNECTION_CONFIG, auth: state, autoConnect: false })
			try {
				await expect(sock.sendRawMessage(Buffer.from([0, 1]))).rejects.toMatchObject({
					message: 'Connection Closed',
					output: { statusCode: DisconnectReason.connectionClosed }
				})
			} finally {
				await sock.destroy()
				await clear()
			}
		})

		it('rejects with the error passed to ws.send callback or thrown synchronously', async () => {
			const { state, clear } = await makeSession()
			const sock = makeSocket({ ...DEFAULT_CONNECTION_CONFIG, auth: state, autoConnect: false })
			const ws = sock.ws as unknown as FakeSocketClient
			ws.state = 'open'
			try {
				const cbErr = new Error('write EPIPE')
				ws.failNextSend = cbErr
				await expect(sock.sendRawMessage(Buffer.from([0, 1]))).rejects.toBe(cbErr)

				const syncErr = new Error('sync send failure')
				ws.throwNextSend = syncErr
				await expect(sock.sendRawMessage(Buffer.from([0, 1]))).rejects.toBe(syncErr)
			} finally {
				await sock.destroy()
				await clear()
			}
		})

		it('rejects with Boom 408 and the stack of the caller when ws.send stalls past connectTimeoutMs', async () => {
			const { state, clear } = await makeSession()
			const sock = makeSocket({
				...DEFAULT_CONNECTION_CONFIG,
				auth: state,
				autoConnect: false,
				connectTimeoutMs: 25
			})
			const ws = sock.ws as unknown as FakeSocketClient
			ws.state = 'open'
			ws.hangNextSend = true
			try {
				let caught: unknown
				try {
					await sock.sendRawMessage(Buffer.from([0, 1]))
				} catch (err) {
					caught = err
				}

				expect(caught).toBeInstanceOf(Boom)
				const boom = caught as Boom<{ stack?: string }>
				expect(boom.message).toBe('Timed Out')
				expect(boom.output.statusCode).toBe(DisconnectReason.timedOut)
				expect(typeof boom.stack).toBe('string')
				// the file, as Bun leaves out the names of some functions
				expect(boom.data?.stack).toContain('socket-waiters-and-close.test')
				expect(Object.getOwnPropertyDescriptor(boom.data, 'stack')).toMatchObject({ writable: true })
			} finally {
				await sock.destroy()
				await clear()
			}
		})
	})
})
