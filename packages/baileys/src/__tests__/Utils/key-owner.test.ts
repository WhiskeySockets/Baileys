import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals'
import P from 'pino'
import { setFlagsFromString } from 'v8'
import { runInNewContext } from 'vm'
import { DEFAULT_CONNECTION_CONFIG } from '../../Defaults'
import type { SignalDataSet, SignalKeyStore, SignalKeyStoreWithRecordTransaction } from '../../Types'
import { initAuthCreds, makeCacheableSignalKeyStore } from '../../Utils/auth-utils'
import { BufferJSON } from '../../Utils/generics'
import { getKeysUser, logins } from '../../Utils/key-owner'
import { closeMessage, leaveMessage, readText, takeMessage } from '../../Utils/open-messages'
import {
	beginMessage,
	connect,
	makeAccount,
	makeAdvance,
	makeHeldStore,
	makeKeys,
	settle
} from '../TestUtils/reconnect'

const logger = P({ level: 'silent' })
const advance = makeAdvance(jest)
// full collections take long when the test process has a large heap
jest.setTimeout(30_000)

const session = [{ type: 'session', id: 'a' }] as const
const read = async (keys: Pick<SignalKeyStore, 'get'>, id = 'a') => (await keys.get('session', [id]))[id]
const save = async (keys: SignalKeyStore, value: number[], id = 'a') =>
	keys.set({ session: { [id]: Buffer.from(value) } })
/** adds a number to what is saved, as a new message does with a session */
const append = (keys: SignalKeyStoreWithRecordTransaction, value: number, id = 'a') =>
	keys.transactWith({ records: [{ type: 'session', id }] }, async () => {
		await save(keys, [...((await read(keys, id)) ?? []), value], id)
	})
const outcome = (work: Promise<unknown>) =>
	work.then(
		() => 'done',
		(error: Error) => error.message
	)
const REFUSED = 'Connection Closed'

describe('a socket that logs in with the keys of another one', () => {
	it('waits for what the old one saves before it reads or changes a key', async () => {
		const { state, holdSaves, stopHolding, releaseSaves } = makeAccount()
		const old = connect(state)
		holdSaves()
		const saving = append(old.keys, 1)
		await settle()
		stopHolding()

		const next = connect(state)
		const found = read(next.keys)
		const appending = append(next.keys, 2)
		let isRead = false
		void found.then(() => (isRead = true))
		await settle()
		expect(isRead).toBe(false)

		releaseSaves()
		await Promise.all([saving, appending])
		expect(await found).toEqual(Buffer.from([1]))
		expect(await read(next.keys)).toEqual(Buffer.from([1, 2]))
	})

	it('runs what it was asked for meanwhile in the same order', async () => {
		const { state, holdSaves, stopHolding, releaseSaves } = makeAccount()
		const old = connect(state)
		holdSaves()
		const saving = append(old.keys, 1)
		await settle()
		stopHolding()
		const next = connect(state)
		const all = [2, 3, 4, 5].map(value => append(next.keys, value))
		releaseSaves()
		await Promise.all([saving, ...all])
		expect(await read(next.keys)).toEqual(Buffer.from([1, 2, 3, 4, 5]))
	})

	it('is known by its login, also when the app opens its store again', async () => {
		const { state, keys, holdSaves, stopHolding, releaseSaves } = makeAccount()
		const old = connect(state)
		holdSaves()
		const saving = append(old.keys, 1)
		await settle()
		stopHolding()
		const creds = JSON.parse(JSON.stringify(state.creds, BufferJSON.replacer), BufferJSON.reviver)
		const next = connect({ creds, keys: { ...keys } })
		const appending = append(next.keys, 2)
		await settle()
		releaseSaves()
		await Promise.all([saving, appending])
		expect(await read(keys)).toEqual(Buffer.from([1, 2]))
	})

	it('does not wait for another login, and does not end it', async () => {
		const { state, holdSaves, stopHolding, releaseSaves } = makeAccount()
		const onLost = jest.fn()
		const one = connect(state, { onLost })
		holdSaves()
		const saving = append(one.keys, 1)
		await settle()
		stopHolding()
		const other = connect({ creds: initAuthCreds(), keys: state.keys })
		await append(other.keys, 2, 'b')
		releaseSaves()
		await saving
		await append(one.keys, 3)
		expect(onLost).not.toHaveBeenCalled()
	})

	it('does not end that of another account which was made from the same login data', async () => {
		const { state } = makeAccount()
		const withAccount = (id: string) => ({ ...state, creds: { ...state.creds, me: { id } } })
		const onLost = jest.fn()
		const one = connect(withAccount('15550000001:1@s.whatsapp.net'), { onLost })
		await append(one.keys, 1)
		const other = connect(withAccount('15550000002:1@s.whatsapp.net'))
		await append(other.keys, 2, 'b')
		await append(one.keys, 3)
		expect(onLost).not.toHaveBeenCalled()
	})

	it('ends the old one that was made before it was paired', async () => {
		const { state } = makeAccount()
		const onLost = jest.fn()
		const old = makeKeys(state, { onLost })
		await append(old.keys, 1)
		state.creds.me = { id: '15550000001:1@s.whatsapp.net' }
		old.takeOver()
		await append(old.keys, 2)
		await append(connect(state).keys, 3)
		expect(onLost).toHaveBeenCalledTimes(1)
		expect(await outcome(append(old.keys, 9))).toBe(REFUSED)
		expect(await read(state.keys)).toEqual(Buffer.from([1, 2, 3]))
	})

	it('ends the old one, once', async () => {
		const { state } = makeAccount()
		const onLost = jest.fn()
		connect(state, { onLost })
		expect(onLost).not.toHaveBeenCalled()
		const onNextLost = jest.fn()
		const next = connect(state, { onLost: onNextLost })
		expect(onLost).toHaveBeenCalledTimes(1)
		// it logs in again
		next.takeOver()
		expect(onNextLost).not.toHaveBeenCalled()
		connect(state)
		expect(onLost).toHaveBeenCalledTimes(1)
	})

	it('can get the keys that the old one had', async () => {
		const { state } = makeAccount()
		const old = connect(state)
		await append(old.keys, 1)
		await old.leave(0)
		const next = makeKeys({ creds: state.creds, keys: old.keys })
		next.takeOver()
		await append(next.keys, 2)
		// with a new cache in front of them
		const another = connect({ creds: state.creds, keys: next.keys })
		await append(another.keys, 3)
		expect(await read(state.keys)).toEqual(Buffer.from([1, 2, 3]))
	})

	it('reads nothing twice, and nothing again after its login', async () => {
		const { state, calls } = makeAccount()
		const cached = makeCacheableSignalKeyStore(state.keys, logger)
		const login = () => {
			const socket = makeKeys({ creds: state.creds, keys: cached })
			socket.takeOver()
			return socket
		}

		const old = login()
		await append(old.keys, 1)
		await old.leave(0)
		const { get } = calls
		const next = login()
		await append(next.keys, 2)
		await read(next.keys)
		expect(calls.get).toBe(get)
	})
})

describe('a socket whose login another one has', () => {
	it('starts nothing any more, and can still read', async () => {
		const { state, calls } = makeAccount()
		const warn = jest.fn()
		const old = connect(state, { warn })
		await append(old.keys, 1)
		connect(state)
		const { set } = calls
		expect(await outcome(append(old.keys, 2))).toBe(REFUSED)
		expect(await outcome(old.keys.transaction(() => save(old.keys, [4]), 'me'))).toBe(REFUSED)
		expect(warn).not.toHaveBeenCalled()
		// an app that doesn't catch the error would crash
		expect(await outcome(save(old.keys, [3]))).toBe('done')
		expect(warn).toHaveBeenCalledTimes(1)
		expect(calls.set).toBe(set)
		expect(await read(old.keys)).toEqual(Buffer.from([1]))
	})

	it('can still save the secret of a message', async () => {
		const { state, rows } = makeAccount()
		const old = connect(state)
		connect(state)
		const secret = { secret: Buffer.alloc(32, 1) }
		await old.keys.set({ 'message-secret': { a: secret } })
		expect(rows['message-secret']!.a).toEqual(secret)
	})

	it.each([0, 1, 2, 3, 4, 5])(
		'saves nothing that the other one does not wait for, if that logs in %i steps later',
		async steps => {
			const { state, holdSaves, releaseSaves } = makeAccount()
			const old = connect(state)
			await append(old.keys, 1)
			holdSaves()
			const saving = outcome(save(old.keys, [9]))
			for (let i = 0; i < steps; i++) await Promise.resolve()
			const reading = read(connect(state).keys)
			await settle()
			releaseSaves()
			const found = await reading
			await saving
			expect(await read(state.keys)).toEqual(found)
		}
	)

	it('finishes a transaction that runs, with those inside of it, but starts none that waits', async () => {
		const { state } = makeAccount()
		const old = connect(state)
		let goOn!: () => void
		const isTold = new Promise<void>(resolve => (goOn = resolve))
		const running = old.keys.transactWith({ records: session }, async () => {
			await isTold
			await append(old.keys, 1)
			await old.keys.transaction(() => append(old.keys, 2, 'b'), 'me')
		})
		const waiting = outcome(append(old.keys, 9))
		await settle()
		const next = connect(state)
		const appending = append(next.keys, 3)
		await settle()
		goOn()
		await running
		expect(await waiting).toBe(REFUSED)
		await appending
		expect(await read(state.keys)).toEqual(Buffer.from([1, 3]))
		expect(await read(state.keys, 'b')).toEqual(Buffer.from([2]))
	})

	it('goes on with nothing when the other one leaves, like all that wait with it', async () => {
		const { state, rows, holdSaves, stopHolding, releaseSaves } = makeAccount()
		const first = connect(state)
		holdSaves()
		const saving = append(first.keys, 1)
		await settle()
		stopHolding()
		const waiting = [first, connect(state), connect(state)].map(({ keys }, i) => outcome(append(keys, i + 2)))
		await connect(state).leave(0)
		releaseSaves()
		await saving
		expect(await Promise.all(waiting)).toEqual([REFUSED, REFUSED, REFUSED])
		expect(rows.session).toEqual({ a: Buffer.from([1]) })
	})

	it('is told so at once, and does not wait for what it saves itself', async () => {
		const { state, holdSaves, stopHolding, releaseSaves } = makeAccount()
		const old = connect(state)
		holdSaves()
		const saving = append(old.keys, 1)
		await settle()
		stopHolding()
		connect(state)
		let result: string | undefined
		const refused = outcome(append(old.keys, 2)).then(message => (result = message))
		await settle()
		expect(result).toBe(REFUSED)
		releaseSaves()
		await Promise.all([saving, refused])
	})

	it('can finish the messages it began, and the other one waits for that', async () => {
		const { state } = makeAccount()
		const old = connect(state)
		await append(old.keys, 1)
		const message = beginMessage(old.keys)
		const next = connect(state)
		const appending = append(next.keys, 3)
		// a message can need several transactions
		await append(old.keys, 2)
		await settle()
		expect(await read(state.keys)).toEqual(Buffer.from([1, 2]))
		closeMessage(message)
		await appending
		expect(await outcome(append(old.keys, 9))).toBe(REFUSED)
		expect(await read(state.keys)).toEqual(Buffer.from([1, 2, 3]))
	})

	it('can use the keys again when the other one is gone', async () => {
		const { state, holdSaves, stopHolding, releaseSaves } = makeAccount()
		const old = connect(state)
		holdSaves()
		const saving = append(old.keys, 1)
		await settle()
		stopHolding()
		const next = connect(state)
		const appending = append(next.keys, 2)
		releaseSaves()
		await Promise.all([saving, appending])
		await next.leave(0)
		expect(await outcome(append(old.keys, 3, 'b'))).toBe('done')
	})

	it('can take it back when it has only saved so far', async () => {
		const { state } = makeAccount()
		const old = connect(state)
		await save(old.keys, [1])
		await save(connect(state).keys, [2])
		old.takeOver()
		expect(await read(old.keys)).toEqual(Buffer.from([2]))
	})

	it('can take it back, and then has what the other one saved', async () => {
		const { state, holdSaves, stopHolding, releaseSaves } = makeAccount()
		const old = connect(state)
		await append(old.keys, 1)
		const next = connect(state)
		await append(next.keys, 2)
		holdSaves()
		const saving = append(next.keys, 3)
		await settle()
		stopHolding()

		old.takeOver()
		const appending = append(old.keys, 4)
		await settle()
		releaseSaves()
		await Promise.all([saving, appending])
		expect(await read(old.keys)).toEqual(Buffer.from([1, 2, 3, 4]))
		expect(await outcome(append(next.keys, 5))).toBe(REFUSED)
	})

	it.each([true, false])(
		'does not put an old value over that of one that is gone too (it left first: %s)',
		async first => {
			const { state } = makeAccount()
			const warn = jest.fn()
			const old = connect(state, { warn })
			await append(old.keys, 1)
			const older = await read(old.keys)
			if (first) await old.leave(0)
			const next = connect(state)
			await append(next.keys, 2)
			await next.leave(0)
			if (!first) await old.leave(0)

			await old.keys.set({ session: { a: older! } })
			expect(warn).toHaveBeenCalledTimes(1)
			expect(await read(connect(state).keys)).toEqual(Buffer.from([1, 2]))
		}
	)

	it('does not remember what it was reading when it took it back', async () => {
		const { state } = makeAccount()
		let answer: (() => void) | undefined
		let isSlow = false
		const keys: SignalKeyStore = {
			...state.keys,
			get: async (type, ids) => {
				const found = await state.keys.get(type, ids)
				if (isSlow) await new Promise<void>(resolve => (answer = resolve))
				return found
			}
		}
		const old = connect({ ...state, keys })
		const next = connect(state)
		await append(next.keys, 1)
		isSlow = true
		const reading = read(old.keys)
		await settle()
		isSlow = false
		await append(next.keys, 2)
		old.takeOver()
		await append(old.keys, 3, 'b')
		answer!()
		await reading
		expect(await read(old.keys)).toEqual(Buffer.from([1, 2]))
	})

	it('begins no message that lets it save again', async () => {
		const { state } = makeAccount()
		const old = connect(state)
		const next = connect(state)
		await append(next.keys, 1)
		beginMessage(old.keys)
		expect(await outcome(append(old.keys, 2))).toBe(REFUSED)
	})

	it('removes only what was saved since from the cache of the app', async () => {
		const { state } = makeAccount()
		const removed: string[] = []
		const flushAll = jest.fn(() => {})
		const cache = { get: () => undefined, set: () => {}, del: (id: string) => void removed.push(id), flushAll }
		const next = makeKeys({ creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger, cache) })
		await read(next.keys)
		next.takeOver()
		await read(next.keys)
		expect(removed).toEqual([])

		await append(connect(state).keys, 1, 'b')
		next.takeOver()
		await read(next.keys)
		expect(removed).toEqual(['session.b'])
		expect(flushAll).not.toHaveBeenCalled()

		// it doesn't remember what others save for days
		const records = Object.fromEntries(Array.from({ length: 1_001 }, (_, id) => [id, Buffer.from([1])]))
		await connect(state).keys.set({ session: records })
		next.takeOver()
		await read(next.keys)
		expect(removed).toHaveLength(1)
		expect(flushAll).toHaveBeenCalledTimes(1)
	})

	it('goes on when the cache of the app does not answer', async () => {
		const { state } = makeAccount()
		const values = new Map<string, unknown>()
		const del = jest.fn(async () => {
			throw new Error('no connection')
		})
		const cached = makeCacheableSignalKeyStore(state.keys, logger, {
			get: <T>(key: string) => values.get(key) as T | undefined,
			set: (key, value) => void values.set(key, value),
			del,
			flushAll: () => {}
		})
		const old = makeKeys({ creds: state.creds, keys: cached })
		old.takeOver()
		await append(old.keys, 1)
		await append(connect(state).keys, 2, 'b')
		old.takeOver()
		await append(old.keys, 3)
		expect(del).toHaveBeenCalledTimes(1)
	})
})

describe('the caches of the app', () => {
	/** A cache that an app passes in */
	const makeCache = () => {
		const values = new Map<string, unknown>()
		return {
			values,
			get: <T>(key: string) => values.get(key) as T | undefined,
			set: (key: string, value: unknown) => void values.set(key, value),
			del: jest.fn(async (key: string): Promise<void> => {
				values.delete(key)
			}),
			flushAll: jest.fn(async () => values.clear())
		}
	}

	const login = (state: ReturnType<typeof makeAccount>['state'], keys: SignalKeyStore) => {
		const socket = makeKeys({ creds: state.creds, keys })
		socket.takeOver()
		return socket
	}

	it.each(['the same cache', 'its values', 'the keys of the old socket', 'a new cache over those keys'])(
		'have no old value for a third socket that gets %s',
		async what => {
			const { state } = makeAccount()
			const cache = makeCache()
			const cached = makeCacheableSignalKeyStore(state.keys, logger, cache)
			const old = login(state, cached)
			await append(old.keys, 1)
			await old.leave(0)
			const between = connect(state)
			await append(between.keys, 2)
			await between.leave(0)

			const keys: Record<string, () => SignalKeyStore> = {
				'the same cache': () => cached,
				'its values': () => makeCacheableSignalKeyStore(state.keys, logger, cache),
				'the keys of the old socket': () => old.keys,
				'a new cache over those keys': () => makeCacheableSignalKeyStore(old.keys, logger)
			}
			const next = login(state, keys[what]!())
			expect(await read(next.keys)).toEqual(Buffer.from([1, 2]))
			await append(next.keys, 3)
			expect(await read(state.keys)).toEqual(Buffer.from([1, 2, 3]))
		}
	)

	it('get no old value from a save that ends after the next login', async () => {
		const { state, holdSaves, stopHolding, releaseSaves } = makeAccount()
		const old = connect(state)
		holdSaves('after')
		const saving = outcome(save(old.keys, [1]))
		await settle()
		stopHolding()
		const { login: shared } = getKeysUser(old.keys)!
		// the next socket stopped waiting for it
		shared.running.clear()
		await append(connect(state).keys, 2)
		old.takeOver()
		await settle()
		releaseSaves()
		await saving
		expect(await read(old.keys)).toEqual(Buffer.from([1, 2]))
	})

	it.each(['fails', 'does not answer'])('are not asked for what they could not remove, when that %s', async what => {
		const { state } = makeAccount()
		const cache = makeCache()
		const old = login(state, makeCacheableSignalKeyStore(state.keys, logger, cache))
		await append(old.keys, 1)
		await append(connect(state).keys, 2)
		const { del } = cache
		cache.del = jest.fn(() =>
			what === 'fails' ? Promise.reject(new Error('no connection')) : new Promise<void>(() => {})
		)
		old.takeOver()
		expect(await read(old.keys)).toEqual(Buffer.from([1, 2]))
		await append(old.keys, 3)
		expect(await read(old.keys)).toEqual(Buffer.from([1, 2, 3]))
		expect(await read(state.keys)).toEqual(Buffer.from([1, 2, 3]))

		if (what === 'fails') {
			// it is used again once that worked
			cache.del = del
			await read(old.keys)
			await settle()
			await read(old.keys)
			expect(cache.values.get('session.a')).toEqual(Buffer.from([1, 2, 3]))
		}
	})

	it('are not asked for what a failed save could not remove', async () => {
		const { state } = makeAccount()
		const values = new Map<string, unknown>()
		const cache = {
			get: <T>(key: string) => values.get(key) as T | undefined,
			set: (key: string, value: unknown) => void values.set(key, value),
			del: async () => {
				throw new Error('cache is down')
			},
			flushAll: () => values.clear()
		}
		const log = () => connect({ creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger, cache) })
		const old = log()
		await save(old.keys, [1])
		const { set } = state.keys
		state.keys.set = async data => {
			await set(data)
			throw new Error('answer lost')
		}

		expect(await outcome(save(old.keys, [2]))).toBe('answer lost')
		state.keys.set = set
		expect(await read(log().keys)).toEqual(Buffer.from([2]))
	})

	it('are not used at all while they can not be emptied', async () => {
		const { state } = makeAccount()
		const cache = makeCache()
		const old = login(state, makeCacheableSignalKeyStore(state.keys, logger, cache))
		await append(old.keys, 1)
		const records = Object.fromEntries(Array.from({ length: 1_001 }, (_, id) => [id, Buffer.from([1])]))
		const next = connect(state)
		await next.keys.set({ session: records })
		await append(next.keys, 2)
		cache.flushAll.mockImplementation(async () => {
			throw new Error('no connection')
		})
		old.takeOver()
		expect(await read(old.keys)).toEqual(Buffer.from([1, 2]))
		await append(old.keys, 3)
		expect(await read(old.keys)).toEqual(Buffer.from([1, 2, 3]))
	})
})

describe('a socket that has not logged in yet', () => {
	it('shares nothing with others if it has no identity key yet', async () => {
		const onLost = jest.fn()
		const { state } = makeAccount()
		const creds = {} as typeof state.creds
		makeKeys({ creds, keys: state.keys }, { onLost }).takeOver()
		makeKeys({ creds, keys: state.keys }).takeOver()
		expect(onLost).not.toHaveBeenCalled()
	})

	it('can use the keys if no other one has them', async () => {
		const { state } = makeAccount()
		const first = makeKeys(state)
		await append(first.keys, 1)
		await first.leave(0)
		await append(makeKeys(state).keys, 2)
		expect(await read(state.keys)).toEqual(Buffer.from([1, 2]))
	})

	it('waits for what a closed one still saves', async () => {
		const { state, holdSaves, stopHolding, releaseSaves } = makeAccount()
		const old = connect(state)
		holdSaves()
		const saving = append(old.keys, 1)
		await settle()
		stopHolding()
		await old.leave(0)
		const appending = append(makeKeys(state).keys, 2)
		await settle()
		releaseSaves()
		await Promise.all([saving, appending])
		expect(await read(state.keys)).toEqual(Buffer.from([1, 2]))
	})

	it('takes them from no other one, and has the newest once it logs in', async () => {
		const { state } = makeAccount()
		const onLost = jest.fn()
		const old = connect(state, { onLost })
		await append(old.keys, 1)
		const next = makeKeys({ creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) })
		expect(await read(next.keys)).toEqual(Buffer.from([1]))
		expect(await outcome(append(next.keys, 9))).toBe(REFUSED)
		await append(old.keys, 2)
		expect(onLost).not.toHaveBeenCalled()

		next.takeOver()
		await append(next.keys, 3)
		expect(await read(state.keys)).toEqual(Buffer.from([1, 2, 3]))
	})
})

describe('a socket that is destroyed', () => {
	it('does not wait for what another one saves', async () => {
		const { state, holdSaves, releaseSaves } = makeAccount()
		holdSaves()
		const saving = append(connect(state).keys, 1)
		await settle()
		const next = connect(state)
		let hasLeft = false
		const leaving = next.leave(2_000).then(() => (hasLeft = true))
		await settle()
		expect(hasLeft).toBe(true)
		releaseSaves()
		await Promise.all([saving, leaving])
	})

	it('waits until its changes are saved, and saves nothing after that', async () => {
		const { state, holdSaves, releaseSaves } = makeAccount()
		const old = connect(state)
		holdSaves()
		const saving = append(old.keys, 1)
		await settle()
		let hasLeft = false
		const leaving = old.leave(2_000).then(() => (hasLeft = true))
		await settle()
		expect(hasLeft).toBe(false)
		releaseSaves()
		await Promise.all([leaving, saving])
		expect(await outcome(append(old.keys, 2))).toBe(REFUSED)
		expect(await read(state.keys)).toEqual(Buffer.from([1]))
	})

	it('waits for all that a message saves', async () => {
		const { state, holdSaves, releaseSaves } = makeAccount()
		const { keys, leave } = connect(state)
		holdSaves()
		const saving = append(keys, 1)
		let message: Promise<void> = saving
		for (const value of [2, 3, 4]) message = message.then(() => settle(3)).then(() => append(keys, value))
		const node = beginMessage(keys)
		void message.then(() => closeMessage(node))
		// the connection didn't wait for it any longer
		leaveMessage(node)
		await settle()
		const leaving = leave(2_000)
		await settle()
		releaseSaves()
		await Promise.all([leaving, message])
		expect(await read(state.keys)).toEqual(Buffer.from([1, 2, 3, 4]))
	})

	it.each(['before', 'after'])(
		'can still save the keys that come with a message which the app got %s the end, and the next one waits for them',
		async when => {
			const { state } = makeAccount()
			const old = connect(state)
			await append(old.keys, 1)
			const [message, unread] = [beginMessage(old.keys), beginMessage(old.keys)]
			if (when === 'before') takeMessage(message)
			for (const node of [message, unread]) leaveMessage(node)
			takeMessage(message)
			await readText(unread, Buffer.from('content'), async () => Buffer.from('text'))
			await old.leave(0)
			await append(old.keys, 2)
			// the app can't get another one from a socket that has ended
			expect(takeMessage(unread)).toBe(false)
			const appending = append(connect(state).keys, 3)
			expect(takeMessage(unread)).toBe(false)
			closeMessage(message)
			await appending
			expect(await outcome(append(old.keys, 9))).toBe(REFUSED)
			expect(await read(state.keys)).toEqual(Buffer.from([1, 2, 3]))
		}
	)

	it('saves what the app still changes if there is no other one, but starts no transaction', async () => {
		const { state } = makeAccount()
		const warn = jest.fn()
		const old = connect(state, { warn })
		await old.leave(0)
		await save(old.keys, [1])
		expect(await outcome(append(old.keys, 2))).toBe(REFUSED)
		expect(await read(connect(state).keys)).toEqual(Buffer.from([1]))
		expect(warn).not.toHaveBeenCalled()
	})

	it.each([true, false])('does not wait for a message that is closed (read for another socket: %s)', async isLost => {
		const { state, holdSaves, releaseSaves } = makeAccount()
		const { keys, leave } = connect(state)
		holdSaves()
		const saving = append(keys, 1)
		await settle()
		const node = beginMessage(keys)
		await readText(node, Buffer.from('content'), async () => Buffer.from('text'))
		if (isLost) connect(state)
		leaveMessage(node)
		closeMessage(node)
		leaveMessage(node)
		expect(getKeysUser(keys)!.messages.size).toBe(0)
		const leaving = leave(60_000)
		releaseSaves()
		await Promise.all([leaving, saving])
	})

	it('lets a message that was taken just now reach the app first', async () => {
		const { keys, leave } = connect(makeAccount().state)
		const node = beginMessage(keys)
		leaveMessage(node)
		await settle()
		let hasLeft = false
		const leaving = leave(0).then(() => (hasLeft = true))
		takeMessage(node)
		for (let i = 0; i < 100; i++) await Promise.resolve()
		expect(hasLeft).toBe(false)
		await leaving
	})

	it('does not wait for a message that saves nothing', async () => {
		const { keys, leave } = connect(makeAccount().state)
		beginMessage(keys)
		await settle()
		let hasLeft = false
		void leave(2_000).then(() => (hasLeft = true))
		await settle()
		expect(hasLeft).toBe(true)
	})

	it('does not wait for all that others still want to save', async () => {
		const { state, calls } = makeAccount()
		const set: SignalKeyStore['set'] = async data => {
			await settle(3)
			await state.keys.set(data)
		}

		const { keys, leave } = connect({ ...state, keys: { ...state.keys, set } })
		let saving = append(keys, 0)
		for (let i = 1; i < 10; i++) saving = saving.then(() => append(keys, i))
		const refused = outcome(saving)
		await settle(2)
		await leave(2_000)
		expect(await refused).toBe(REFUSED)
		expect(calls.set).toBe(1)
	})

	it('waits for the secrets that are saved after the ones before', async () => {
		const { state, holdSaves, releaseSaves } = makeAccount()
		const { keys, leave } = connect(state)
		await settle()
		holdSaves()
		const saving = save(keys, [1]).then(async () => {
			// the store of the secrets needs a few steps in between
			for (let i = 0; i < 20; i++) await Promise.resolve()
			await save(keys, [2])
		})
		await settle()
		const leaving = leave(2_000)
		await settle()
		releaseSaves()
		await leaving
		expect(await outcome(saving)).toBe('done')
		expect(await read(state.keys)).toEqual(Buffer.from([2]))
	})
})

it('no timer is left when the old socket was done in time', async () => {
	const start = jest.spyOn(globalThis, 'setTimeout')
	const stop = jest.spyOn(globalThis, 'clearTimeout')
	try {
		const { state, holdSaves, stopHolding, releaseSaves } = makeAccount()
		holdSaves()
		const saving = append(connect(state).keys, 1)
		await settle()
		stopHolding()
		const appending = append(connect(state).keys, 2)
		releaseSaves()
		await Promise.all([saving, appending])
		const timers = start.mock.results.filter((_, i) => start.mock.calls[i]![1] === 10_000)
		expect(timers.length).toBeGreaterThan(0)
		const stopped = stop.mock.calls.map(([timer]) => timer)
		for (const { value } of timers) expect(stopped.includes(value as NodeJS.Timeout)).toBe(true)
	} finally {
		start.mockRestore()
		stop.mockRestore()
	}
})

describe('a key store that does not answer', () => {
	beforeEach(() => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] })
	})
	afterEach(() => {
		jest.useRealTimers()
	})

	it('holds up the next socket for 10 seconds, however many older ones there are, and only once', async () => {
		const { state, calls, holdSaves, stopHolding } = makeAccount()
		holdSaves()
		for (const id of ['a', 'b', 'c']) {
			append(connect(state).keys, 1, id).catch(() => {})
			await settle()
			await advance(1_000)
		}

		stopHolding()
		const { set } = calls
		const appending = outcome(append(connect(state).keys, 2, 'd'))
		await advance(9_000)
		expect(calls.set).toBe(set)
		await advance(1_500)
		expect(calls.set).toBe(set + 1)
		expect(await appending).toBe('done')

		const another = outcome(append(connect(state).keys, 3, 'd'))
		await advance(0)
		expect(await another).toBe('done')
		// until all calls were reported
		await advance(40_000)
		expect(jest.getTimerCount()).toBe(0)
	})

	it('gets nothing more from the old socket after that', async () => {
		const { state, rows, calls } = makeAccount()
		const old = connect(state, { maxCommitRetries: 5 })
		let goOn!: () => void
		const isTold = new Promise<void>(resolve => (goOn = resolve))
		const late = outcome(
			old.keys.transactWith({ records: session }, async () => {
				await isTold
				await save(old.keys, [9])
			})
		)
		await settle()
		const appending = append(connect(state).keys, 1)
		await advance(10_000)
		await appending
		const { set } = calls
		goOn()
		await settle()
		// it doesn't try again
		expect(await late).toBe(REFUSED)
		expect(calls.set).toBe(set)
		expect(rows.session!.a).toEqual(Buffer.from([1]))
	})

	it.each([false, true])('gets no save again that has failed since (has its login back: %s)', async isBack => {
		const { state, calls } = makeAccount()
		let fail: (() => void) | undefined
		const set: SignalKeyStore['set'] = () =>
			new Promise((_, reject) => (fail = () => reject(new Error('no connection'))))
		const old = connect({ ...state, keys: { ...state.keys, set } }, { maxCommitRetries: 5 })
		const late = outcome(append(old.keys, 9))
		await settle()
		const appending = append(connect(state).keys, 1)
		await advance(10_000)
		await appending
		if (isBack) old.takeOver()
		const failFirst = fail!
		fail = undefined
		failFirst()
		await settle()
		await advance(1_000)
		expect(fail).toBeUndefined()
		expect(await late).toBe(REFUSED)
		expect(calls.set).toBe(1)
	})

	it('gets no save from the old socket that waited for its turn', async () => {
		const { state } = makeAccount()
		const old = connect(state)
		let goOn!: () => void
		const isTold = new Promise<void>(resolve => (goOn = resolve))
		const late = outcome(old.keys.transactWith({ records: session }, () => isTold))
		const waiting = outcome(save(old.keys, [9]))
		await settle()
		const appending = append(connect(state).keys, 1)
		await advance(10_000)
		await appending
		goOn()
		expect([await late, await waiting]).toEqual([REFUSED, REFUSED])
		expect(await read(state.keys)).toEqual(Buffer.from([1]))
	})

	it('gets nothing more of what was given up, also if the socket has its login back', async () => {
		const { state } = makeAccount()
		const old = connect(state)
		let goOn!: () => void
		const isTold = new Promise<void>(resolve => (goOn = resolve))
		const late = outcome(
			old.keys.transactWith({ records: session }, async () => {
				const found = (await read(old.keys)) ?? []
				await isTold
				await save(old.keys, [...found, 9])
			})
		)
		await settle()
		const next = connect(state)
		const appending = append(next.keys, 1)
		await advance(10_000)
		await appending
		old.takeOver()
		goOn()
		expect(await late).toBe(REFUSED)
		expect(await read(old.keys)).toEqual(Buffer.from([1]))
	})

	it('does not lock out a socket that has its login back afterwards', async () => {
		const { state, holdSaves, stopHolding, releaseSaves } = makeAccount()
		const old = connect(state)
		holdSaves()
		const saving = append(old.keys, 1)
		await settle()
		stopHolding()
		connect(state)
		await advance(11_000)
		releaseSaves()
		await saving
		old.takeOver()
		await append(old.keys, 2)
		expect(await read(state.keys)).toEqual(Buffer.from([1, 2]))
	})

	it('does not lock out a socket that has its login back meanwhile', async () => {
		const { state, holdSaves, stopHolding, releaseSaves } = makeAccount()
		const old = connect(state)
		holdSaves()
		const saving = append(old.keys, 1)
		await settle()
		stopHolding()
		connect(state)
		await advance(1_000)
		old.takeOver()
		await advance(20_000)
		releaseSaves()
		await saving
		await append(old.keys, 2)
		expect(await read(state.keys)).toEqual(Buffer.from([1, 2]))
	})

	it('does not hold up a socket that has its login back for its own transaction', async () => {
		const { state } = makeAccount()
		const old = connect(state)
		let goOn!: () => void
		const isTold = new Promise<void>(resolve => (goOn = resolve))
		let result: string | undefined
		void outcome(
			old.keys.transactWith({ records: session }, async () => {
				await isTold
				await read(old.keys)
				await save(old.keys, [1])
			})
		).then(message => (result = message))
		await settle()
		connect(state)
		old.takeOver()
		goOn()
		await settle()
		expect(result).toBe('done')
	})

	it('reads what others have saved, also if it lost its login again while it waited for them', async () => {
		const { state, holdSaves, stopHolding, releaseSaves } = makeAccount()
		const first = connect(state)
		await append(first.keys, 1)
		const second = connect(state)
		await append(second.keys, 2)
		holdSaves()
		const saving = append(second.keys, 9, 'b')
		await settle()
		stopHolding()
		first.takeOver()
		second.takeOver()
		releaseSaves()
		await saving
		await settle()

		first.takeOver()
		await append(first.keys, 3)
		expect(await read(state.keys)).toEqual(Buffer.from([1, 2, 3]))
	})

	it('reads what others have saved, also if it only read since it lost its login while it waited', async () => {
		const { state, holdSaves, stopHolding, releaseSaves } = makeAccount()
		const first = connect(state)
		await append(first.keys, 1)
		const second = connect(state)
		await append(second.keys, 2)
		holdSaves()
		const saving = append(second.keys, 9, 'b')
		await settle()
		stopHolding()
		first.takeOver()
		second.takeOver()
		releaseSaves()
		await saving
		await settle()
		expect(await read(first.keys)).toEqual(Buffer.from([1, 2]))
		await append(second.keys, 3)

		first.takeOver()
		await append(first.keys, 4)
		expect(await read(state.keys)).toEqual(Buffer.from([1, 2, 3, 4]))
	})

	it('reads what others have saved, also if an earlier wait of it was over by then', async () => {
		const { state } = makeAccount()
		const { set } = state.keys
		const first = connect(state)
		await append(first.keys, 1)
		const release: (() => void)[] = []
		const slow: SignalKeyStore['set'] = async data => {
			await new Promise<void>(resolve => release.push(resolve))
			await set(data)
		}

		const second = connect({ ...state, keys: { ...state.keys, set: slow } })
		const saving = [append(second.keys, 8, 'b')]
		await settle()
		first.takeOver()
		second.takeOver()
		saving.push(append(second.keys, 2), append(second.keys, 9, 'c'))
		await advance(5_000)
		first.takeOver()
		// the first wait ends here, the second one goes on
		await advance(5_500)
		release[1]!()
		await settle()
		second.takeOver()
		release[0]!()
		release[2]!()
		await Promise.all(saving)
		await settle()

		first.takeOver()
		await append(first.keys, 3)
		expect(await read(state.keys)).toEqual(Buffer.from([1, 2, 3]))
	})

	it('gets nothing from a socket that lost the login in its second wait, when the first one was over', async () => {
		const { state } = makeAccount()
		const release: (() => void)[] = []
		const slow: SignalKeyStore['set'] = async data => {
			await new Promise<void>(resolve => release.push(resolve))
			await state.keys.set(data)
		}

		const first = connect({ ...state, keys: { ...state.keys, set: slow } })
		const saving = [outcome(append(first.keys, 1))]
		await settle()
		const second = connect(state)
		beginMessage(second.keys)
		const early = outcome(append(second.keys, 2, 'b'))
		await advance(5_000)
		first.takeOver()
		saving.push(outcome(append(first.keys, 1, 'b')))
		await settle()
		second.takeOver()
		await advance(5_500)
		first.takeOver()
		for (const go of release) go()
		expect(await Promise.all(saving)).toEqual(['done', 'done'])
		expect(await early).toBe(REFUSED)
	})

	it('gets nothing from a socket that lost the login before it was its turn', async () => {
		const { state, holdSaves, stopHolding, releaseSaves } = makeAccount()
		const first = connect(state)
		holdSaves()
		const saving = append(first.keys, 1)
		await settle()
		stopHolding()
		const second = connect(state)
		const message = beginMessage(second.keys)
		const early = outcome(append(second.keys, 2))
		first.takeOver()
		await settle()
		releaseSaves()
		await saving
		expect(await early).toBe(REFUSED)
		closeMessage(message)
		await append(first.keys, 3)
		expect(await read(state.keys)).toEqual(Buffer.from([1, 3]))
	})

	it('gets nothing from any socket that waited for one that has its login back', async () => {
		const { state, holdSaves, stopHolding, releaseSaves } = makeAccount()
		const first = connect(state)
		holdSaves()
		const saving = append(first.keys, 1)
		await settle()
		stopHolding()
		const second = connect(state)
		beginMessage(second.keys)
		const early = outcome(append(second.keys, 2))
		connect(state)
		second.takeOver()
		connect(state)
		first.takeOver()
		await settle()
		releaseSaves()
		await saving
		expect(await early).toBe(REFUSED)
		await append(first.keys, 3)
		expect(await read(state.keys)).toEqual(Buffer.from([1, 3]))
	})

	it('still gets what comes with a message from before, if that socket had its login back for a moment', async () => {
		const { state } = makeAccount()
		const first = connect(state)
		await settle()
		const message = beginMessage(first.keys)
		takeMessage(message)
		connect(state)
		first.takeOver()
		const third = connect(state)
		expect(await outcome(append(first.keys, 1))).toBe('done')
		closeMessage(message)
		await append(third.keys, 2)
		expect(await read(state.keys)).toEqual(Buffer.from([1, 2]))
	})

	it('holds up a socket for each time it takes its login back', async () => {
		const { state, holdSaves, stopHolding, releaseSaves } = makeAccount()
		const first = connect(state)
		const second = connect(state)
		holdSaves()
		append(second.keys, 1).catch(() => {})
		await settle()
		first.takeOver()
		const newest = save(first.keys, [2], 'b')
		await advance(5_000)
		second.takeOver()
		const saving = append(second.keys, 1, 'b')
		await settle()
		stopHolding()
		first.takeOver()
		// the first wait is over by then, the second one isn't
		await advance(7_000)
		releaseSaves()
		await Promise.all([saving, newest])
		expect(await read(state.keys, 'b')).toEqual(Buffer.from([2]))
	})

	it('holds up the end of a socket no longer than told, and the next one waits for the call', async () => {
		const { state, holdSaves, stopHolding, releaseSaves } = makeAccount()
		const old = connect(state)
		holdSaves()
		const saving = append(old.keys, 1)
		const waiting = outcome(append(old.keys, 9))
		await settle()
		stopHolding()
		let hasLeft = false
		void old.leave(2_000).then(() => (hasLeft = true))
		await advance(1_500)
		expect(hasLeft).toBe(false)
		await advance(1_000)
		expect(hasLeft).toBe(true)

		const appending = append(connect(state).keys, 2)
		await advance(5_000)
		releaseSaves()
		await Promise.all([saving, appending])
		expect(await waiting).toBe(REFUSED)
		expect(await read(state.keys)).toEqual(Buffer.from([1, 2]))
		await advance(5_000)
		expect(jest.getTimerCount()).toBe(0)
	})
})

describe('a save that fails when a socket ends', () => {
	const { transactionOpts } = DEFAULT_CONNECTION_CONFIG
	const preKey = { public: Buffer.from('public'), private: Buffer.from('private') }

	beforeEach(() => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] })
	})
	afterEach(() => {
		jest.useRealTimers()
	})

	/** a socket whose first saves fail, with the delay between tries that apps have */
	const connectWithFailures = (failures: number, options?: Parameters<typeof connect>[1]) => {
		const account = makeAccount()
		const tries: SignalDataSet[] = []
		const set: SignalKeyStore['set'] = async data => {
			if (tries.push(data) <= failures) throw new Error('busy')
			await account.state.keys.set(data)
		}

		const state = { ...account.state, keys: { ...account.state.keys, set } }
		return { ...account, tries, state, old: connect(state, { ...transactionOpts, ...options }) }
	}

	const addPreKey = (keys: SignalKeyStoreWithRecordTransaction) =>
		keys.transaction(async () => keys.set({ 'pre-key': { 1: preKey } }), 'pre-keys')

	it('is tried again at once', async () => {
		const { old, rows } = connectWithFailures(1)
		const saving = outcome(addPreKey(old.keys))
		await settle()
		const timers = jest.getTimerCount()
		await old.leave(2_000)
		expect(rows['pre-key']).toEqual({ 1: preKey })
		expect(await saving).toBe('done')
		expect(getKeysUser(old.keys)!.retryWaits!.size).toBe(0)
		// no wait is left
		expect(jest.getTimerCount()).toBe(timers - 1)
	})

	it.each([true, false])('is tried again at once when the next one logs in (it has ended: %s)', async hasEnded => {
		const { old, state } = connectWithFailures(hasEnded ? 2 : 1)
		const saving = outcome(addPreKey(old.keys))
		await settle()
		if (hasEnded) {
			void old.leave(2_000)
			await advance(2_000)
		}

		expect(await connect(state).keys.get('pre-key', ['1'])).toEqual({ 1: preKey })
		expect(await saving).toBe('done')
	})

	it('is saved only if the next one is there, as the app can use the store for another account', async () => {
		const { old, rows, state, tries } = connectWithFailures(2)
		const saving = outcome(addPreKey(old.keys))
		await settle()
		void old.leave(2_000)
		await advance(15_000)
		expect(tries).toHaveLength(2)
		expect(rows['pre-key']).toBeUndefined()

		expect(await connect(state).keys.get('pre-key', ['1'])).toEqual({ 1: preKey })
		expect(await saving).toBe('done')
	})

	it('is given up and logged if there is no next one for a while', async () => {
		const error = jest.fn()
		const { old, tries } = connectWithFailures(2, { error })
		const saving = outcome(addPreKey(old.keys))
		await settle()
		void old.leave(2_000)
		await advance(30_000)
		expect(await saving).toBe('The socket has ended')
		expect(tries).toHaveLength(2)
		expect(error).toHaveBeenCalledWith(
			{ err: expect.objectContaining({ message: 'The socket has ended' }), keys: { 'pre-key': 1 } },
			'gave up saving keys'
		)
	})

	it('does not hold up the next one if it fails again', async () => {
		const { old, state, tries } = connectWithFailures(Infinity)
		const saving = outcome(addPreKey(old.keys))
		await settle()
		void old.leave(2_000)
		await advance(2_000)
		expect(await connect(state).keys.get('pre-key', ['1'])).toEqual({})
		expect(await saving).toBe(REFUSED)
		await advance(5_000)
		expect(tries).toHaveLength(3)
	})

	it('is tried again as before if it is of a message that the app has', async () => {
		const { old, state, tries } = connectWithFailures(3)
		const message = beginMessage(old.keys)
		takeMessage(message)
		const saving = outcome(append(old.keys, 1))
		void saving.then(() => closeMessage(message))
		await settle()
		void old.leave(2_000)
		await advance(2_000)
		const appending = append(connect(state).keys, 2)
		await advance(4_000)
		expect(await saving).toBe('done')
		await appending
		expect(tries).toHaveLength(5)
		expect(await read(state.keys)).toEqual(Buffer.from([1, 2]))
	})

	it('is not tried again once the next one has stopped waiting, also if the socket has its login back', async () => {
		const { old, state, tries } = connectWithFailures(5)
		takeMessage(beginMessage(old.keys))
		const saving = outcome(append(old.keys, 1))
		await settle()
		const next = connect(state)
		await advance(10_000)
		await append(next.keys, 2)
		expect(tries).toHaveLength(6)
		old.takeOver()
		await advance(5_000)
		expect(await saving).toBe(REFUSED)
		expect(tries).toHaveLength(6)
		expect(await read(state.keys)).toEqual(Buffer.from([2]))
	})

	it.each(['session', 'sender-key'] as const)(
		'is not tried again after the end if it is of a message, as the next one can read that: %s',
		async type => {
			const { old, state, tries } = connectWithFailures(2)
			const add = (keys: SignalKeyStoreWithRecordTransaction, value: number) =>
				keys.transactWith({ records: [{ type, id: 'a' }] }, async () => {
					const { a } = await keys.get(type, ['a'])
					await keys.set({ [type]: { a: Buffer.from([...(a ?? []), value]) } })
				})
			const saving = outcome(add(old.keys, 1))
			await settle()
			void old.leave(2_000)
			await advance(5_000)
			expect(await saving).toBe(REFUSED)
			expect(tries).toHaveLength(2)
			await add(connect(state).keys, 2)
			expect(await state.keys.get(type, ['a'])).toEqual({ a: Buffer.from([2]) })
		}
	)

	it('is not begun after the end', async () => {
		const { old, tries } = connectWithFailures(0)
		let goOn!: () => void
		const isTold = new Promise<void>(resolve => (goOn = resolve))
		const saving = outcome(
			old.keys.transaction(async () => {
				await isTold
				await old.keys.set({ 'pre-key': { 1: preKey } })
			}, 'pre-keys')
		)
		await settle()
		void old.leave(2_000)
		await advance(2_000)
		goOn()
		expect(await saving).toBe(REFUSED)
		expect(tries).toHaveLength(0)
	})
})

declare const Bun: { gc(sync: boolean): void } | undefined

describe('sockets that are gone', () => {
	setFlagsFromString('--expose-gc')
	const collect = typeof Bun === 'undefined' ? (runInNewContext('gc') as () => void) : () => Bun.gc(true)
	const collectAll = async () => {
		for (let i = 0; i < 4; i++) {
			await settle()
			collect()
		}

		await settle()
	}

	it('are not kept in memory, also if the app never ended them', async () => {
		const { keys } = makeHeldStore()
		const creds = initAuthCreds()
		const sockets: WeakRef<object>[] = []
		for (let i = 0; i < 50; i++) {
			const { keys: made } = makeKeys({ creds, keys: { ...keys } })
			sockets.push(new WeakRef(made))
			await append(made, i).catch(() => {})
			makeKeys({ creds, keys: { ...keys } }).takeOver()
		}

		await collectAll()
		// a few can still be on the stack
		expect(sockets.filter(socket => socket.deref()).length).toBeLessThan(10)
	})

	it('are not kept in memory by one that goes on', async () => {
		const { state } = makeAccount()
		const { keys } = connect(state)
		await settle()
		const { login } = getKeysUser(keys)!
		const sockets: WeakRef<object>[] = []
		for (let i = 0; i < 50; i++) {
			const cached = makeCacheableSignalKeyStore(state.keys, logger)
			sockets.push(new WeakRef(cached))
			makeKeys({ creds: state.creds, keys: cached })
		}

		expect(login.changed.size).toBe(51)
		await collectAll()
		expect(sockets.filter(socket => socket.deref()).length).toBeLessThan(10)
		await save(keys, [1])
		expect(login.changed.size).toBeLessThan(10)
	})

	it('leave no finished changes behind while the login is used', async () => {
		const { state } = makeAccount()
		const { keys } = connect(state)
		await makeKeys(state).leave(0)
		for (let i = 0; i < 3; i++) await append(keys, i)
		await save(keys, [9])
		const message = beginMessage(keys)
		await readText(message, Buffer.from('content'), async () => Buffer.from('text'))
		closeMessage(message)
		const { login, messages } = getKeysUser(keys)!
		expect([login.running, login.unread, messages].map(({ size }) => size)).toEqual([0, 0, 0])
		expect([...login.changed.values()].map(records => records?.size)).toEqual([0])
	})

	it('leave nothing of their login behind', async () => {
		await collectAll()
		const before = logins.size
		for (let i = 0; i < 50; i++) await append(makeKeys(makeAccount().state).keys, i)
		await collectAll()
		expect(logins.size - before).toBeLessThan(10)
	})

	it('leave the messages that the app did not get', async () => {
		const content = Buffer.from('content')
		const states = Array.from({ length: 20 }, () => makeAccount().state)
		for (const state of states) {
			const { keys, leave } = makeKeys(state)
			const node = beginMessage(keys, 'UNREAD')
			await readText(node, content, async () => Buffer.from('text'))
			leaveMessage(node)
			await leave(0)
			closeMessage(node)
		}

		await collectAll()
		for (const state of states) {
			const again = beginMessage(connect(state).keys, 'UNREAD')
			const text = await readText(again, content, async () => {
				throw new Error('used')
			})
			expect(Buffer.from(text).toString()).toBe('text')
		}
	})

	it('do not take the login of the next one with them', async () => {
		const states = Array.from({ length: 20 }, () => makeAccount().state)
		for (const state of states) await append(makeKeys(state).keys, 1)
		await settle()
		collect()
		// the old logins are gone, but this is told later
		const sockets = states.map(state => makeKeys(state))
		await collectAll()
		for (const { signedIdentityKey } of states.map(({ creds }) => creds)) {
			expect(logins.has(Buffer.from(signedIdentityKey.public).toString('base64'))).toBe(true)
		}

		expect(sockets).toHaveLength(20)
	})
})
