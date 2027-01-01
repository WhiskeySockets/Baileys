import { Boom } from '@hapi/boom'
import { jest } from '@jest/globals'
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
	it.each(['connecting', 'open', 'creds'] as const)('finishes login when a %s listener throws', async event => {
		const { state, clear } = await makeSession()
		state.creds.me = { id: '15550000001:1@s.whatsapp.net', name: 'Test' }
		const sock = makeSocket({ ...DEFAULT_CONNECTION_CONFIG, auth: state, autoConnect: false, reconnect: false })
		const ws = sock.ws as unknown as FakeSocketClient
		const fail = jest.fn(() => {
			throw new Error('private listener details')
		})
		sock.ev.on('connection.update', ({ connection }) => {
			if (event !== 'creds' && connection === event) fail()
		})
		sock.ev.on('creds.update', ({ me }) => {
			if (event === 'creds' && me?.lid) fail()
		})
		try {
			const connected = sock.connect()
			await new Promise(resolve => setImmediate(resolve))
			ws.state = 'open'
			ws.onSentNode = (_, cb) => {
				cb?.(new Error('skip login queries'))
				return true
			}

			ws.emit('CB:success', { tag: 'success', attrs: { lid: '9990001:1@lid' } })
			await raceTimeout(connected)
			expect(fail).toHaveBeenCalledTimes(1)
		} finally {
			await sock.destroy()
			await clear()
		}
	})

	describe.each(['creds', 'open'] as const)('a %s listener that ends the connection during login', event => {
		it.each([
			['end', true],
			['disconnect', true],
			['destroy', true],
			['end', false],
			['disconnect', false],
			['destroy', false]
		] as const)('with %s() stops the login (throws: %s)', async (method, throws) => {
			const { state, clear } = await makeSession()
			state.creds.me = { id: '15550000001:1@s.whatsapp.net', name: 'Test' }
			const sock = makeSocket({ ...DEFAULT_CONNECTION_CONFIG, auth: state, autoConnect: false, reconnect: false })
			const ws = sock.ws as unknown as FakeSocketClient
			const failure = new Error('save failed')
			let ended: Promise<unknown> | undefined
			let opened = 0
			const stop = () => {
				ended = Promise.resolve(sock[method](failure))
				if (throws) throw failure
			}

			sock.ev.on('connection.update', ({ connection }) => {
				if (connection !== 'open') return
				opened++
				if (event === 'open') stop()
			})
			sock.ev.on('creds.update', ({ me }) => {
				if (event === 'creds' && me?.lid) stop()
			})
			try {
				const connected = sock.connect().then(
					() => 'connected',
					() => 'rejected'
				)
				await new Promise(resolve => setImmediate(resolve))
				ws.state = 'open'
				ws.onSentNode = (_, cb) => {
					cb?.(new Error('skip login queries'))
					return true
				}

				ws.emit('CB:success', { tag: 'success', attrs: { lid: '9990001:1@lid' } })
				expect(await raceTimeout(connected)).toBe('rejected')
				await ended
				expect(opened).toBe(event === 'open' ? 1 : 0)
			} finally {
				await sock.destroy()
				await clear()
			}
		})
	})

	it('keeps rotating QR codes when a listener throws on the timer', async () => {
		const { state, clear } = await makeSession()
		const sock = makeSocket({ ...DEFAULT_CONNECTION_CONFIG, auth: state, autoConnect: false, qrTimeout: 10 })
		const ws = sock.ws as unknown as FakeSocketClient
		ws.state = 'open'
		let seen = 0
		try {
			const third = new Promise<void>(resolve => {
				sock.ev.on('connection.update', ({ qr }) => {
					if (!qr) return
					if (++seen === 2) throw new Error('private QR details')
					if (seen === 3) resolve()
				})
			})
			const refs = ['one', 'two', 'three'].map(ref => ({ tag: 'ref', attrs: {}, content: Buffer.from(ref) }))
			ws.emit('CB:iq,type:set,pair-device', {
				tag: 'iq',
				attrs: { id: 'pair', type: 'set' },
				content: [{ tag: 'pair-device', attrs: {}, content: refs }]
			})
			await raceTimeout(third)
		} finally {
			await sock.destroy()
			await clear()
		}
	})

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

	describe.each(['disconnect', 'destroy'] as const)('%s()', how => {
		it.each(['before the first connection', 'after a connection ended'])('ends a wait that started %s', async start => {
			const { state, clear } = await makeSession()
			const sock = makeSocket({
				...DEFAULT_CONNECTION_CONFIG,
				auth: state,
				autoConnect: false,
				defaultQueryTimeoutMs: undefined
			})
			try {
				if (start === 'after a connection ended') {
					sock.connect().catch(() => {})
					await sock.disconnect()
				}

				const waiting = sock.waitForMessage('early-tag')
				const reason = new Error('stopped by the app')
				void sock[how](reason)
				await expect(raceTimeout(waiting)).rejects.toBe(reason)
				expect(sock.ws.listenerCount('TAG:early-tag')).toBe(0)
			} finally {
				await sock.destroy()
				await clear()
			}
		})
	})

	it('gives an error, not the close code, to a wait that started while the connection closes', async () => {
		const { state, clear } = await makeSession()
		const sock = makeSocket({ ...DEFAULT_CONNECTION_CONFIG, auth: state, autoConnect: false })
		const ws = sock.ws as unknown as FakeSocketClient
		ws.close = async () => {
			await new Promise(resolve => setTimeout(resolve, 10))
			ws.state = 'closed'
			ws.emit('close', 1005)
		}

		try {
			sock.connect().catch(() => {})
			void sock.disconnect()
			await expect(raceTimeout(sock.waitForMessage('late-tag'))).rejects.toMatchObject({
				message: 'Connection Closed',
				output: { statusCode: DisconnectReason.connectionClosed }
			})
		} finally {
			await sock.destroy()
			await clear()
		}
	})

	it('keeps the WebSocket close code and reason on the disconnect error', async () => {
		const { state, clear } = await makeSession()
		const sock = makeSocket({ ...DEFAULT_CONNECTION_CONFIG, auth: state, autoConnect: false, reconnect: false })
		const ws = sock.ws as unknown as FakeSocketClient
		try {
			const closed = new Promise<any>(resolve => {
				sock.ev.on('connection.update', ({ connection, lastDisconnect }) => {
					if (connection === 'close') resolve(lastDisconnect)
				})
			})
			sock.connect().catch(() => {})
			await new Promise(resolve => setImmediate(resolve))
			ws.state = 'closed'
			ws.emit('close', 1011, Buffer.from('server error'))
			const lastDisconnect = await raceTimeout(closed)
			expect(lastDisconnect.error).toMatchObject({
				message: 'Connection Terminated',
				output: { statusCode: DisconnectReason.connectionClosed },
				data: { wsCode: 1011, wsReason: 'server error' }
			})
		} finally {
			await sock.destroy()
			await clear()
		}
	})

	it.each(['disconnect', 'destroy'] as const)('%s() ends a wait while a reconnect is scheduled', async how => {
		const { state, clear } = await makeSession()
		const sock = makeSocket({
			...DEFAULT_CONNECTION_CONFIG,
			auth: state,
			autoConnect: false,
			defaultQueryTimeoutMs: undefined,
			reconnect: () => 60_000
		})
		const ws = sock.ws as unknown as FakeSocketClient
		try {
			sock.connect().catch(() => {})
			await ws.close()
			await new Promise(resolve => setTimeout(resolve, 10))

			const waiting = sock.waitForMessage('between')
			void sock[how]()
			await expect(raceTimeout(waiting)).rejects.toMatchObject({
				output: { statusCode: DisconnectReason.connectionClosed }
			})
		} finally {
			await sock.destroy()
			await clear()
		}
	})

	it.each(['gets its answer from the next connection', 'ends with the next disconnect()'])(
		'a wait that starts after the connection closed, while disconnect() still runs, %s',
		async outcome => {
			const { state, clear } = await makeSession()
			const sock = makeSocket({
				...DEFAULT_CONNECTION_CONFIG,
				auth: state,
				autoConnect: false,
				defaultQueryTimeoutMs: undefined
			})
			const ws = sock.ws as unknown as FakeSocketClient
			let waiting: Promise<BinaryNode> | undefined
			sock.registerConnectionEndHandler(async () => {
				waiting ??= sock.waitForMessage<BinaryNode>('next-connection')
				waiting.catch(() => {})
				await new Promise(resolve => setTimeout(resolve, 5))
			})
			try {
				sock.connect().catch(() => {})
				const disconnecting = sock.disconnect()
				sock.connect().catch(() => {})
				await disconnecting
				await new Promise(resolve => setTimeout(resolve, 5))
				expect(ws.state).toBe('connecting')

				if (outcome === 'ends with the next disconnect()') {
					const reason = new Error('stopped by the app')
					void sock.disconnect(reason)
					await expect(raceTimeout(waiting!)).rejects.toBe(reason)
					return
				}

				const answer: BinaryNode = { tag: 'iq', attrs: { id: 'next-connection' } }
				ws.emit('TAG:next-connection', answer)
				await expect(raceTimeout(waiting!)).resolves.toBe(answer)
			} finally {
				await sock.destroy()
				await clear()
			}
		}
	)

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

		it('creates no error for a write that succeeds', async () => {
			const { state, clear } = await makeSession()
			const sock = makeSocket({ ...DEFAULT_CONNECTION_CONFIG, auth: state, autoConnect: false })
			const ws = sock.ws as unknown as FakeSocketClient
			ws.state = 'open'
			ws.send = (_data, cb) => {
				setImmediate(() => cb?.())
				return true
			}

			const errors = jest.spyOn(globalThis, 'Error')
			try {
				await sock.sendRawMessage(Buffer.from([0, 1, 2]))
				expect(errors).not.toHaveBeenCalled()
			} finally {
				errors.mockRestore()
				await sock.destroy()
				await clear()
			}
		})

		it('gives each write its own deadline and ignores a callback that comes after it', async () => {
			const { state, clear } = await makeSession()
			const sock = makeSocket({ ...DEFAULT_CONNECTION_CONFIG, auth: state, autoConnect: false, connectTimeoutMs: 50 })
			const ws = sock.ws as unknown as FakeSocketClient
			ws.state = 'open'
			const callbacks: ((err?: Error) => void)[] = []
			ws.send = (_data, cb) => {
				callbacks.push(cb!)
				return true
			}

			jest.useFakeTimers()
			try {
				const timers = jest.getTimerCount()
				const results: string[] = []
				const write = (name: string) =>
					sock.sendRawMessage(Buffer.of(1)).then(
						() => results.push(name),
						(err: Boom) => results.push(`${name} ${err.output.statusCode}`)
					)

				const first = write('first')
				await jest.advanceTimersByTimeAsync(10)
				const second = write('second')
				const third = write('third')
				callbacks[1]!()
				await second
				await jest.advanceTimersByTimeAsync(39)
				expect(results).toEqual(['second'])
				await jest.advanceTimersByTimeAsync(1)
				expect(results).toEqual(['second', 'first 408'])
				callbacks[0]!(new Error('late'))
				await jest.advanceTimersByTimeAsync(10)
				await Promise.all([first, third])
				expect(results).toEqual(['second', 'first 408', 'third 408'])
				expect(jest.getTimerCount()).toBe(timers)
			} finally {
				jest.useRealTimers()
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

	describe('re-entrant close from registerConnectionEndHandler', () => {
		it.each(['end', 'destroy'] as const)(
			'does not hang when a connection end handler awaits %s() during disconnect() and keeps event order',
			async method => {
				const { state, clear } = await makeSession()
				const sock = makeSocket({ ...DEFAULT_CONNECTION_CONFIG, auth: state, autoConnect: false, reconnect: false })
				const ws = sock.ws as unknown as FakeSocketClient
				const order: string[] = []

				sock.ev.on('connection.update', ({ connection }) => {
					if (connection === 'close') order.push('close')
				})
				sock.registerConnectionEndHandler(async () => {
					order.push('conn-end-1-start')
					await sock[method](undefined)
					order.push('conn-end-1-after')
				})
				sock.registerConnectionEndHandler(() => {
					order.push('conn-end-2')
				})
				sock.registerSocketEndHandler(() => {
					order.push('socket-end')
				})

				try {
					const connected = sock.connect()
					connected.catch(() => {})
					ws.state = 'open'

					await raceTimeout(sock.disconnect())
					expect(sock.getStatus()).toBe('destroyed')
					expect(order).toEqual(['conn-end-1-start', 'conn-end-1-after', 'conn-end-2', 'close', 'socket-end'])
				} finally {
					await clear()
				}
			}
		)

		it.each(['end', 'destroy'] as const)(
			'does not hang or reconnect when a connection end handler awaits %s() on a transport close',
			async method => {
				const { state, clear } = await makeSession()
				const sock = makeSocket({
					...DEFAULT_CONNECTION_CONFIG,
					auth: state,
					autoConnect: false,
					reconnect: () => 5
				})
				const ws = sock.ws as unknown as FakeSocketClient
				const order: string[] = []
				let socketEnded!: () => void
				const done = new Promise<void>(resolve => (socketEnded = resolve))

				sock.ev.on('connection.update', ({ connection }) => {
					if (connection === 'close') order.push('close')
				})
				sock.registerConnectionEndHandler(async () => {
					order.push('conn-end-start')
					await sock[method](undefined)
					order.push('conn-end-after')
				})
				sock.registerSocketEndHandler(() => {
					order.push('socket-end')
					socketEnded()
				})

				try {
					const connected = sock.connect()
					connected.catch(() => {})
					ws.state = 'open'
					ws.state = 'closed'
					ws.emit('close')

					await raceTimeout(done)
					await new Promise(resolve => setTimeout(resolve, 25))
					expect(sock.getStatus()).toBe('destroyed')
					expect(order).toEqual(['conn-end-start', 'conn-end-after', 'close', 'socket-end'])
				} finally {
					await clear()
				}
			}
		)

		it('does not hang when a connection end handler awaits disconnect() during disconnect()', async () => {
			const { state, clear } = await makeSession()
			const sock = makeSocket({ ...DEFAULT_CONNECTION_CONFIG, auth: state, autoConnect: false, reconnect: false })
			const ws = sock.ws as unknown as FakeSocketClient
			const order: string[] = []

			sock.ev.on('connection.update', ({ connection }) => {
				if (connection === 'close') order.push('close')
			})
			sock.registerConnectionEndHandler(async () => {
				order.push('conn-end-start')
				await sock.disconnect()
				order.push('conn-end-after')
			})

			try {
				const connected = sock.connect()
				connected.catch(() => {})
				ws.state = 'open'

				await raceTimeout(sock.disconnect())
				expect(sock.getStatus()).toBe('closed')
				expect(order).toEqual(['conn-end-start', 'conn-end-after', 'close'])
			} finally {
				await sock.destroy()
				await clear()
			}
		})

		it.each(['end', 'destroy'] as const)(
			'still waits for full destruction when an external caller awaits %s() during an async connection end handler',
			async method => {
				const { state, clear } = await makeSession()
				const sock = makeSocket({ ...DEFAULT_CONNECTION_CONFIG, auth: state, autoConnect: false, reconnect: false })
				const ws = sock.ws as unknown as FakeSocketClient
				const order: string[] = []
				let handlerStarted!: () => void
				const started = new Promise<void>(resolve => (handlerStarted = resolve))
				let releaseHandler!: () => void
				const released = new Promise<void>(resolve => (releaseHandler = resolve))

				sock.ev.on('connection.update', ({ connection }) => {
					if (connection === 'close') order.push('close')
				})
				sock.registerConnectionEndHandler(async () => {
					order.push('conn-end-start')
					handlerStarted()
					await released
					order.push('conn-end-after')
				})
				sock.registerSocketEndHandler(() => {
					order.push('socket-end')
				})

				try {
					const connected = sock.connect()
					connected.catch(() => {})
					ws.state = 'open'

					const disconnecting = sock.disconnect()
					await raceTimeout(started)

					let externalResolved = false
					const externalClose = sock[method](undefined).then(() => {
						externalResolved = true
						expect(sock.getStatus()).toBe('destroyed')
						order.push('external-resolved')
					})
					await new Promise(resolve => setTimeout(resolve, 15))
					expect(externalResolved).toBe(false)

					releaseHandler()
					await raceTimeout(Promise.all([disconnecting, externalClose]))
					expect(order).toEqual(['conn-end-start', 'conn-end-after', 'close', 'socket-end', 'external-resolved'])
				} finally {
					await clear()
				}
			}
		)

		describe.each(['end', 'destroy'] as const)('with %s()', method => {
			/** a connected socket whose connection-end handler runs `inHandler` once */
			const setup = async (inHandler: (sock: ReturnType<typeof makeSocket>) => unknown) => {
				const { state, clear } = await makeSession()
				const sock = makeSocket({ ...DEFAULT_CONNECTION_CONFIG, auth: state, autoConnect: false, reconnect: false })
				const ws = sock.ws as unknown as FakeSocketClient
				ws.onSentNode = (_, cb) => {
					cb?.(new Error('skip login queries'))
					return true
				}

				let handled = false
				sock.registerConnectionEndHandler(async () => {
					if (handled) return
					handled = true
					await inHandler(sock)
				})
				const connected = sock.connect()
				await new Promise(resolve => setImmediate(resolve))
				ws.state = 'open'
				ws.emit('CB:success', { tag: 'success', attrs: { lid: '9990001:1@lid' } })
				await raceTimeout(connected)
				return {
					sock,
					teardown: async () => {
						await sock.destroy()
						await clear()
					}
				}
			}

			it('returns to work that a handler of an earlier close started only after the socket end handlers', async () => {
				let firstClosed!: () => void
				const afterFirstClose = new Promise<void>(resolve => (firstClosed = resolve))
				let later!: Promise<void>
				const { sock, teardown } = await setup(sock => {
					// goes on in the async context of the handler
					later = afterFirstClose.then(async () => {
						sock.connect().catch(() => {})
						await sock.disconnect()
					})
				})
				const order: string[] = []
				sock.registerSocketEndHandler(async () => {
					order.push('socket-end')
					await new Promise(resolve => setImmediate(resolve))
					order.push('socket-end-done')
				})
				try {
					await raceTimeout(sock.disconnect())
					const ended = new Promise<void>(resolve => {
						sock.ev.on('connection.update', async ({ connection }) => {
							if (connection !== 'close') return
							order.push('close')
							await sock[method](undefined)
							order.push('returned')
							resolve()
						})
					})
					firstClosed()
					await raceTimeout(Promise.all([later, ended]))
					expect(order).toEqual(['close', 'socket-end', 'socket-end-done', 'returned'])
				} finally {
					await teardown()
				}
			})

			it.each(['calls', 'awaits'] as const)(
				'rejects a connect() made during the close before the socket end handlers finish, if a handler %s it',
				async mode => {
					let connecting!: Promise<unknown>
					const { sock, teardown } = await setup(async sock => {
						connecting = sock.connect().catch(error => error)
						const closing = sock[method](new Error('ended by the handler'))
						if (mode === 'awaits') await closing
					})
					let connectSettled = false
					const settledBeforeSocketEnd = new Promise<boolean>(resolve => {
						sock.registerSocketEndHandler(async () => {
							void connecting.then(() => (connectSettled = true))
							await new Promise(resolve => setImmediate(resolve))
							resolve(connectSettled)
						})
					})
					try {
						await raceTimeout(sock.disconnect(new Error('disconnected by the app')))
						// when connect() can't pass the rejection on yet, it is an unhandled one
						expect(await raceTimeout(settledBeforeSocketEnd)).toBe(true)
						expect(await raceTimeout(connecting)).toBeInstanceOf(Error)
					} finally {
						await teardown()
					}
				}
			)

			it('does not wait for the app to save credentials, as outside a handler', async () => {
				let finishSave!: () => void
				const saving = new Promise<void>(resolve => (finishSave = resolve))
				const order: string[] = []
				const { sock, teardown } = await setup(async sock => {
					sock.ev.emit('creds.update', { lastAccountSyncTimestamp: 1 })
					await sock[method](undefined)
					order.push('returned')
				})
				sock.ev.on('creds.update', async () => {
					order.push('save')
					await saving
					order.push('saved')
				})
				try {
					await raceTimeout(sock.disconnect())
					expect(order).toEqual(['save', 'returned'])
					finishSave()
					await new Promise(resolve => setImmediate(resolve))
					expect(order).toEqual(['save', 'returned', 'saved'])
				} finally {
					finishSave()
					await teardown()
				}
			})
		})

		it('settles connect() when work that a handler started calls disconnect()', async () => {
			const { state, clear } = await makeSession()
			const sock = makeSocket({ ...DEFAULT_CONNECTION_CONFIG, auth: state, autoConnect: false, reconnect: false })
			let firstClosed!: () => void
			const afterFirstClose = new Promise<void>(resolve => (firstClosed = resolve))
			const reason = new Error('stopped by the app')
			let later: Promise<unknown> | undefined
			sock.registerConnectionEndHandler(() => {
				later ??= afterFirstClose.then(async () => {
					const connecting = sock.connect().catch(error => error)
					await sock.disconnect(reason)
					return connecting
				})
			})
			try {
				sock.connect().catch(() => {})
				await raceTimeout(sock.disconnect())
				firstClosed()
				await expect(raceTimeout(later!)).resolves.toBe(reason)
			} finally {
				await sock.destroy()
				await clear()
			}
		})

		it('still sends events that a socket end handler held back when a handler calls end()', async () => {
			const { state, clear } = await makeSession()
			const sock = makeSocket({ ...DEFAULT_CONNECTION_CONFIG, auth: state, autoConnect: false, reconnect: false })
			const updated: unknown[] = []
			sock.ev.on('chats.update', chats => updated.push(...chats.map(({ id }) => id)))
			sock.registerConnectionEndHandler(() => void sock.end(undefined))
			sock.registerSocketEndHandler(() => {
				sock.ev.buffer()
				sock.ev.emit('chats.update', [{ id: '15550000002@s.whatsapp.net', unreadCount: 1 }])
			})
			try {
				sock.connect().catch(() => {})
				await raceTimeout(sock.disconnect())
				expect(updated).toEqual(['15550000002@s.whatsapp.net'])
			} finally {
				await sock.destroy()
				await clear()
			}
		})
	})
})
