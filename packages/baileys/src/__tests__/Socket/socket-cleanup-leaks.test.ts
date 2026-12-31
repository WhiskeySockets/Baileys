import { Boom } from '@hapi/boom'
import { jest } from '@jest/globals'
import EventEmitter, { once } from 'events'
import P from 'pino'
import { WebSocketServer } from 'ws'
import { DEFAULT_CONNECTION_CONFIG } from '../../Defaults'
import makeWASocket from '../../Socket'
import { WebSocketClient } from '../../Socket/Client/websocket'
import { DisconnectReason, type SignalKeyStore, type SocketConfig } from '../../Types'
import { addTransactionCapability, initAuthCreds, makeCacheableSignalKeyStore } from '../../Utils/auth-utils'
import { stringifyMessageIdentity } from '../../Utils/message-identity'
import { readTcTokenIndex } from '../../Utils/tc-token-utils'
import { TtlCache } from '../../Utils/ttl-cache'
import type { BinaryNode } from '../../WABinary'

const makeMemoryStore = (): SignalKeyStore => {
	const data = new Map<string, unknown>()
	return {
		async get(type, ids) {
			const out: Record<string, unknown> = {}
			for (const id of ids) {
				const value = data.get(`${type}:${id}`)
				if (value !== undefined) out[id] = value
			}

			return out as never
		},
		async set(updates) {
			for (const [type, entries] of Object.entries(updates)) {
				for (const [id, value] of Object.entries(entries ?? {})) {
					if (value === null || value === undefined) data.delete(`${type}:${id}`)
					else data.set(`${type}:${id}`, value)
				}
			}
		}
	}
}

const makeTestSocket = (overrides: Partial<SocketConfig> = {}) => {
	const logger = P({ level: 'silent' })
	const creds = initAuthCreds()
	creds.me = { id: '15550001111:1@s.whatsapp.net', lid: '15550001111:1@lid', name: 'Test' }
	return makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		auth: {
			creds,
			keys: makeCacheableSignalKeyStore(makeMemoryStore(), logger)
		},
		logger,
		autoConnect: false,
		...overrides
	})
}

describe('socket cleanup and leak prevention', () => {
	it('shares a single store watchdog interval across many stores instead of leaking one per store', async () => {
		const logger = P({ level: 'silent' })
		const intervalSpy = jest.spyOn(globalThis, 'setInterval')
		try {
			const before = intervalSpy.mock.calls.length
			for (let i = 0; i < 15; i++) {
				const keys = addTransactionCapability(makeMemoryStore(), logger, {
					maxCommitRetries: 1,
					delayBetweenTriesMs: 10
				})
				await keys.get('session', ['peer-1'])
			}

			const created = intervalSpy.mock.calls.length - before
			expect(created).toBeLessThanOrEqual(1)
		} finally {
			intervalSpy.mockRestore()
		}
	})

	it('keeps error listener and app-attached ws listeners intact during late transport errors', async () => {
		const sock = makeWASocket({
			...DEFAULT_CONNECTION_CONFIG,
			logger: P({ level: 'silent' }),
			waWebSocketUrl: 'ws://127.0.0.1:1',
			auth: { creds: initAuthCreds(), keys: { get: async () => ({}), set: async () => {} } }
		})
		const appListener = jest.fn()
		sock.ws.on('CB:custom-app-event', appListener)

		const closing = sock.ws.close()
		await sock.end(undefined)
		await closing

		// Error listener must remain attached so late transport errors never crash with unhandled 'error'.
		expect(sock.ws.listenerCount('error')).toBeGreaterThan(0)
		// App-attached listeners on other events must not be stripped.
		expect(sock.ws.listeners('CB:custom-app-event')).toContain(appListener)
	})

	it('clears armed placeholder resend timer and deletes its own shared-cache entry on socket end', async () => {
		jest.useFakeTimers()
		const sharedCache = new TtlCache<unknown>({ stdTTL: 0 })
		const createSocket = () => {
			const creds = initAuthCreds()
			creds.me = { id: '15550000001:4@s.whatsapp.net', lid: '100000000000001:4@lid', name: 'Test' }
			const sock = makeWASocket({
				...DEFAULT_CONNECTION_CONFIG,
				autoConnect: false,
				auth: { creds, keys: { get: async () => ({}), set: async () => {} } },
				logger: P({ level: 'silent' }),
				placeholderResendCache: sharedCache,
				makeSignalRepository: (...args) => ({
					...DEFAULT_CONNECTION_CONFIG.makeSignalRepository(...args),
					validateSession: async () => ({ exists: true }),
					encryptMessage: async () => ({ type: 'msg' as const, ciphertext: new Uint8Array([1]) })
				})
			})
			Object.defineProperty(sock.ws, 'isOpen', { value: true, configurable: true })
			sock.ws.send = (_frame, cb) => {
				cb?.()
				return true
			}

			return sock
		}

		const clearSpy = jest.spyOn(globalThis, 'clearTimeout')
		const setSpy = jest.spyOn(globalThis, 'setTimeout')
		const key = { remoteJid: '200000000000002@lid', id: 'PLACEHOLDER-MSG-1', fromMe: false }
		const first = createSocket()
		try {
			const req1 = first.requestPlaceholderResend(key)
			await jest.advanceTimersByTimeAsync(2_100)
			const req1Id = await req1
			expect(req1Id).toBeTruthy()
			expect(sharedCache.get(stringifyMessageIdentity(key))).toBeTruthy()

			const timerIdx = setSpy.mock.calls.findIndex(([, delay]) => delay === 8_000)
			expect(timerIdx).toBeGreaterThanOrEqual(0)
			const armedTimer = setSpy.mock.results[timerIdx]?.value

			await first.end(undefined)
			expect(clearSpy).toHaveBeenCalledWith(armedTimer)

			// Wait for the locked cache deletion microtasks to settle, then verify a replacement socket can resend.
			await jest.advanceTimersByTimeAsync(0)
			expect(sharedCache.get(stringifyMessageIdentity(key))).toBeUndefined()

			const second = createSocket()
			try {
				const req2 = second.requestPlaceholderResend(key)
				await jest.advanceTimersByTimeAsync(2_100)
				expect(await req2).toBeTruthy()
			} finally {
				await second.end(undefined)
			}
		} finally {
			clearSpy.mockRestore()
			setSpy.mockRestore()
			sharedCache.close()
			jest.useRealTimers()
		}
	})

	const withToken = async (
		saveIndex: () => Promise<void>,
		readIndex?: () => Promise<void>,
		saveToken?: () => Promise<void>
	) => {
		const data = new Map<string, unknown>()
		const keys: SignalKeyStore = {
			async get(type, ids) {
				if (type === 'tctoken' && ids.includes('__index')) await readIndex?.()

				return Object.fromEntries(ids.filter(id => data.has(type + id)).map(id => [id, data.get(type + id)])) as never
			},
			async set(changes) {
				for (const [type, entries] of Object.entries(changes)) {
					for (const [id, value] of Object.entries(entries ?? {})) {
						if (type === 'tctoken' && id === '__index') await saveIndex()
						else if (type === 'tctoken') await saveToken?.()
						data.set(type + id, value)
					}
				}
			}
		}
		const sock = makeTestSocket({
			transactionOpts: { maxCommitRetries: 1, delayBetweenTriesMs: 0 },
			auth: {
				creds: {
					...initAuthCreds(),
					me: { id: '15550000001:4@s.whatsapp.net', lid: '100000000000001:4@lid', name: 'Test' }
				},
				keys
			}
		})
		sock.ws.connect = () => {}

		sock.ws.close = async () => {}

		Object.defineProperty(sock.ws, 'isOpen', { value: true, configurable: true })
		sock.ws.send = (_frame, cb) => {
			cb?.()
			return true
		}

		const connecting = sock.connect().catch(() => {})
		const user = '200000000000002@lid'
		const notification: BinaryNode = {
			tag: 'notification',
			attrs: { from: user, type: 'privacy_token', id: 'notice' },
			content: [
				{
					tag: 'tokens',
					attrs: {},
					content: [
						{
							tag: 'token',
							attrs: { type: 'trusted_contact', t: String(Math.floor(Date.now() / 1000)) },
							content: new Uint8Array([1])
						}
					]
				}
			]
		}
		const received = Promise.all(
			sock.ws
				.listeners('CB:notification')
				.map(receive => (receive as (node: BinaryNode) => Promise<void>)(notification))
		)
		if (!saveToken) {
			await received
			expect(data.has('tctoken' + user)).toBe(true)
		}

		const reopen = () => {
			void sock.connect().catch(() => {})
			sock.ev.emit('connection.update', { connection: 'open' })
		}

		return { sock, user, data, connecting, received, reopen }
	}

	it.each([false, true])('drains token writes before the app can clear the store (logout: %s)', async logout => {
		let release!: () => void
		const gate = new Promise<void>(resolve => (release = resolve))
		const write = jest.fn(() => gate)
		const { sock, data, user, received } = await withToken(async () => {}, undefined, write)
		await new Promise(resolve => setImmediate(resolve))
		expect(write).toHaveBeenCalledTimes(1)
		sock.ev.on('connection.update', update => {
			if (logout && update.connection === 'close') data.clear()
		})
		const ending = sock.end(logout ? new Boom('logged out', { statusCode: DisconnectReason.loggedOut }) : undefined)
		await new Promise(resolve => setImmediate(resolve))
		release()
		await Promise.all([ending, received])
		if (logout) expect(data.size).toBe(0)
		else expect(await readTcTokenIndex(sock.authState.keys)).toEqual([user])
	})

	it.each(['end', 'destroy', 'disconnect'] as const)('waits for a slow index save on %s', async method => {
		let release!: () => void
		const gate = new Promise<void>(resolve => (release = resolve))
		const save = jest.fn(() => gate)
		const { sock, user, connecting } = await withToken(save)
		let closed = false
		sock.ev.on('connection.update', update => {
			if (update.connection === 'close') closed = true
		})
		const ending = sock[method](undefined)
		await new Promise(resolve => setImmediate(resolve))
		const early = closed
		release()
		await ending
		await connecting
		expect(early).toBe(false)
		expect(save).toHaveBeenCalledTimes(1)
		expect(await readTcTokenIndex(sock.authState.keys)).toEqual([user])
		await sock.destroy()
	})

	it('finishes closing if the trusted-contact index save fails', async () => {
		const save = jest.fn(async () => {
			throw new Error('store failed')
		})
		const { sock } = await withToken(save)
		await sock.end(undefined)
		expect(save).toHaveBeenCalledTimes(1)
		expect(sock.status).toBe('destroyed')
	})

	it.each(['end', 'destroy', 'disconnect'] as const)('does not recreate the index on logout via %s', async method => {
		const save = jest.fn(async () => {})
		const { sock, data } = await withToken(save)
		sock.ev.on('connection.update', update => {
			if (update.connection === 'close') data.clear()
		})
		await sock[method](new Boom('logged out', { statusCode: DisconnectReason.loggedOut }))
		await sock.destroy()
		await new Promise(resolve => setImmediate(resolve))
		expect(save).not.toHaveBeenCalled()
		expect(data.size).toBe(0)
	})

	it.each(['logout', 'timeout'])('abandons a slow index read on %s without a late write', async cause => {
		jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
		let release!: () => void
		const gate = new Promise<void>(resolve => (release = resolve))
		const read = jest.fn(() => gate)
		const save = jest.fn(async () => {})
		try {
			const { sock, data } = await withToken(save, read)
			await jest.advanceTimersByTimeAsync(5001)
			expect(read).toHaveBeenCalledTimes(1)
			const reason = cause === 'logout' ? new Boom('logged out', { statusCode: DisconnectReason.loggedOut }) : undefined
			const ending = sock.end(reason)
			await jest.advanceTimersByTimeAsync(cause === 'logout' ? 1 : 31_000)
			if (cause === 'timeout') expect(sock.status).toBe('destroyed')
			data.clear()
			release()
			await ending
			await new Promise(resolve => setImmediate(resolve))
			expect(save).not.toHaveBeenCalled()
			expect(data.size).toBe(0)
		} finally {
			release()
			jest.useRealTimers()
		}
	})

	it('retries an unsaved index once on reconnect and merges newer entries', async () => {
		jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
		let release!: () => void
		const gate = new Promise<void>(resolve => (release = resolve))
		const read = jest.fn(() => gate)
		const save = jest.fn(async () => {})
		const { sock, user, data, reopen } = await withToken(save, read)
		try {
			const closing = sock.disconnect()
			await jest.advanceTimersByTimeAsync(31_000)
			await closing
			expect(read).toHaveBeenCalledTimes(1)
			expect(save).not.toHaveBeenCalled()

			const other = '300000000000003@lid'
			data.set('tctoken__index', { token: Buffer.from(JSON.stringify([other])) })
			reopen()
			await jest.advanceTimersByTimeAsync(4999)
			expect(read).toHaveBeenCalledTimes(1)
			await jest.advanceTimersByTimeAsync(1)
			expect(save).not.toHaveBeenCalled()
			release()
			await new Promise(resolve => setImmediate(resolve))
			expect(save).toHaveBeenCalledTimes(1)
			expect(await readTcTokenIndex(sock.authState.keys)).toEqual([other, user])
			read.mockClear()

			await sock.disconnect()
			reopen()
			await jest.advanceTimersByTimeAsync(5001)
			expect(read).not.toHaveBeenCalled()
			expect(save).toHaveBeenCalledTimes(1)
		} finally {
			release()
			await sock.destroy()
			jest.useRealTimers()
		}
	})

	it.each([false, true])(
		'indexes a token saved after the close timeout unless logged out (logout: %s)',
		async logout => {
			jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
			let release!: () => void
			const gate = new Promise<void>(resolve => (release = resolve))
			const save = jest.fn(async () => {})
			const write = jest.fn(() => gate)
			const { sock, user, received, data, reopen } = await withToken(save, undefined, write)
			try {
				await new Promise(resolve => setImmediate(resolve))
				expect(write).toHaveBeenCalledTimes(1)
				const closing = sock.disconnect()
				await jest.advanceTimersByTimeAsync(31_000)
				await closing
				if (logout) {
					void sock.connect().catch(() => {})
					await sock.disconnect(new Boom('logged out', { statusCode: DisconnectReason.loggedOut }))
				}

				release()
				await received
				expect(data.has('tctoken' + user)).toBe(true)
				await jest.advanceTimersByTimeAsync(5001)
				expect(save).not.toHaveBeenCalled()

				reopen()
				await jest.advanceTimersByTimeAsync(5001)
				expect(await readTcTokenIndex(sock.authState.keys)).toEqual(logout ? [] : [user])
				expect(save).toHaveBeenCalledTimes(logout ? 0 : 1)
			} finally {
				release()
				await sock.destroy()
				jest.useRealTimers()
			}
		}
	)

	it('forgets a failed index save on logout even when a retry is pending', async () => {
		jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
		const save = jest.fn(async () => {
			throw new Error('store unavailable')
		})
		const { sock, data, reopen } = await withToken(save)
		try {
			await sock.disconnect()
			expect(save).toHaveBeenCalledTimes(1)
			reopen()
			await jest.advanceTimersByTimeAsync(5001)
			expect(save).toHaveBeenCalledTimes(2)
			await sock.disconnect()
			reopen()
			await sock.disconnect(new Boom('logged out', { statusCode: DisconnectReason.loggedOut }))
			data.clear()
			reopen()
			await jest.advanceTimersByTimeAsync(5001)
			expect(save).toHaveBeenCalledTimes(2)
			expect(data.size).toBe(0)
		} finally {
			await sock.destroy()
			jest.useRealTimers()
		}
	})

	it('does not prune an old index after logout cleared the store', async () => {
		const keys = makeMemoryStore()
		const user = '200000000000002@lid'
		await keys.set({ tctoken: { __index: { token: Buffer.from(JSON.stringify([user])) } } })
		let release!: () => void
		const gate = new Promise<void>(resolve => (release = resolve))
		let reading = false
		const get = keys.get
		keys.get = async (type, ids) => {
			if (type === 'tctoken' && ids.includes(user)) {
				reading = true
				await gate
			}

			return get(type, ids)
		}

		const sock = makeTestSocket({ auth: { creds: initAuthCreds(), keys } })
		sock.ev.emit('connection.update', { isOnline: true })
		await new Promise(resolve => setImmediate(resolve))
		expect(reading).toBe(true)
		await sock.end(new Boom('logged out', { statusCode: DisconnectReason.loggedOut }))
		await keys.set({ tctoken: { __index: null } })
		release()
		await new Promise(resolve => setImmediate(resolve))
		expect(await keys.get('tctoken', ['__index'])).toEqual({})
	})

	it('removes underlying WebSocket forwarding listeners after remote close', async () => {
		const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
		await once(server, 'listening')
		server.on('connection', socket => socket.close())
		const address = server.address()
		expect(address && typeof address === 'object').toBe(true)
		const port = (address as { port: number }).port

		const sock = makeWASocket({
			...DEFAULT_CONNECTION_CONFIG,
			logger: P({ level: 'silent' }),
			waWebSocketUrl: `ws://127.0.0.1:${port}`,
			auth: { creds: initAuthCreds(), keys: { get: async () => ({}), set: async () => {} } }
		})
		let closed = 0
		sock.ws.on('close', () => closed++)

		await new Promise<void>(resolve => {
			sock.ev.on('connection.update', ({ connection }) => {
				if (connection === 'close') resolve()
			})
		})
		await new Promise(resolve => setImmediate(resolve))
		server.close()

		expect(closed).toBe(1)
		expect(sock.status).toBe('destroyed')
		const raw = Reflect.get(sock.ws, 'socket') as EventEmitter | null
		expect(raw?.eventNames() ?? []).toEqual([])
	})

	it('rejects an idle waiter with the destruction reason and cancels the timeout', async () => {
		jest.useFakeTimers()
		try {
			const sock = makeTestSocket()
			const reason = new Error('shutting down')
			const before = jest.getTimerCount()
			const waiter = sock.waitForConnectionUpdate(async () => false, 123456)
			await sock.destroy(reason)
			await expect(waiter).rejects.toBe(reason)
			expect(jest.getTimerCount()).toBeLessThanOrEqual(before)
		} finally {
			jest.useRealTimers()
		}
	})

	it('handles ignored waiters and reports 428 on idle destruction', async () => {
		const sock = makeTestSocket()
		const waiter = sock.waitForConnectionUpdate(async () => false)
		void sock.waitForConnectionUpdate(async () => false)
		await sock.destroy()
		await new Promise(resolve => setImmediate(resolve))
		await expect(waiter).rejects.toMatchObject({ output: { statusCode: DisconnectReason.connectionClosed } })
		await expect(sock.waitForConnectionUpdate(async () => true)).rejects.toMatchObject({ output: { statusCode: 428 } })
	})

	it('detaches a cancelled check before a reusable socket reconnects', async () => {
		const sock = makeTestSocket()
		const check = jest.fn(async () => false)
		const waiting = sock.waitForConnectionUpdate(check)
		await sock.disconnect()
		await expect(waiting).rejects.toMatchObject({ output: { statusCode: 428 } })
		const next = sock.waitForConnectionUpdate(async update => update.connection === 'connecting')
		sock.ev.emit('connection.update', { connection: 'connecting' })
		await next
		expect(check).not.toHaveBeenCalled()
		await sock.destroy()
	})

	it('removes underlying WebSocket listeners on WebSocketClient.close()', async () => {
		const client = new WebSocketClient(new URL('ws://127.0.0.1:1'), {
			...DEFAULT_CONNECTION_CONFIG,
			logger: P({ level: 'silent' })
		})
		const fakeWs = new EventEmitter() as EventEmitter & {
			readyState: number
			close: () => void
			terminate: () => void
		}
		fakeWs.readyState = 1 // OPEN
		fakeWs.close = () => {
			fakeWs.readyState = 3 // CLOSED
			fakeWs.emit('close')
		}

		fakeWs.terminate = () => {
			fakeWs.readyState = 3
		}

		fakeWs.on('message', () => {})
		fakeWs.on('error', () => {})
		;(client as unknown as { socket: unknown }).socket = fakeWs

		expect(fakeWs.eventNames().length).toBeGreaterThan(0)
		await client.close()
		expect(fakeWs.eventNames()).toEqual([])
	})
})
