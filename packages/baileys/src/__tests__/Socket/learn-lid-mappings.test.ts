import { afterEach, describe, expect, it, jest } from '@jest/globals'
import P from 'pino'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { LIDMapping, SignalDataSet, SignalDataTypeMap, SignalKeyStore, SocketConfig } from '../../Types'
import type { SignalRepositoryWithLIDStore } from '../../Types/Signal'
import { initAuthCreds, makeCacheableSignalKeyStore } from '../../Utils/auth-utils'
import { BufferJSON } from '../../Utils/generics'
import { locksOf } from '../../Utils/lock-manager'
import { openSqliteAuthStore, useSqliteAuthState } from '../../Utils/use-sqlite-auth-state'
import fixture from '../fixtures/legacy-session-rc9.json'

class FakeSocketClient extends AbstractSocketClient {
	get isOpen() {
		return true
	}
	get isClosed() {
		return false
	}
	get isClosing() {
		return false
	}
	get isConnecting() {
		return false
	}
	connect() {}
	async close() {}
	send(_data: Uint8Array | string, cb?: (err?: Error) => void) {
		cb?.()
		return true
	}
}

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeSocket } = await import('../../Socket/socket')
const { LIDMappingStore } = await import('../../Signal/lid-mapping')

const logger = P({ level: 'silent' })
const openSession = () =>
	JSON.parse(
		JSON.stringify(fixture.alice.store.session['5511900000002.0']),
		BufferJSON.reviver
	) as SignalDataTypeMap['session']

const pn = (i: number) => `4915${1000 + i}@s.whatsapp.net`
const lid = (i: number) => `7${1000 + i}@lid`
const pair = (i: number, to = i): LIDMapping => ({ pn: pn(i), lid: lid(to) })
const pnRow = (i: number) => `4915${1000 + i}`
const lidRow = (i: number) => `7${1000 + i}`
const sessionAtLid = (i: number) => `${lidRow(i)}_1.0`

const seedOf = (contacts: number): SignalDataSet => {
	const ids = Array.from({ length: contacts }, (_, i) => pnRow(i))
	return {
		session: Object.fromEntries(ids.map(id => [`${id}.0`, openSession()])),
		'device-list': Object.fromEntries(ids.map(id => [id, ['0']]))
	}
}

/** an account in a file of its own, or in one that many accounts share */
const openAccount = async (shared: boolean) => {
	if (!shared) return useSqliteAuthState({ dbPath: ':memory:' })
	const store = await openSqliteAuthStore({ dbPath: ':memory:' })
	const { state } = await store.account('one')
	return { state, close: () => store.close() }
}

/** SQLite saves a `set` whole or not at all. `atomic: false` hides that it does, as for a store of an app. */
const makeStore = async (contacts: number, atomic: boolean, shared: boolean) => {
	const { state, close } = await openAccount(shared)
	const keys: SignalKeyStore = atomic ? state.keys : { ...state.keys }
	const { get, set } = state.keys
	/** what is saved */
	const data: Record<string, Record<string, unknown>> = { 'lid-mapping': {} }
	const writes: SignalDataSet[] = []
	const hooks: { beforeSet?: (update: SignalDataSet) => void; afterGet?: (type: string) => Promise<void> } = {}
	keys.get = async (type, ids) => {
		const found = await get(type, ids)
		await new Promise(resolve => setImmediate(resolve))
		await hooks.afterGet?.(type)
		return found
	}

	keys.set = async update => {
		hooks.beforeSet?.(update)
		await new Promise(resolve => setImmediate(resolve))
		await set(update)
		writes.push(update)
		for (const [type, bucket] of Object.entries(update)) {
			data[type] ||= {}
			for (const [id, value] of Object.entries(bucket)) {
				if (value === null) delete data[type]![id]
				else data[type]![id] = value
			}
		}
	}

	await keys.set(seedOf(contacts))
	writes.length = 0
	return { data, writes, hooks, keys, close }
}

/** a promise and what settles it */
const signal = () => {
	let done!: () => void
	const promise = new Promise<void>(resolve => (done = resolve))
	return { promise, done }
}

/** gives everything that can go on the time to do so */
const settle = async () => {
	for (let i = 0; i < 200; i++) await new Promise(resolve => setImmediate(resolve))
}

describe('saving the pairs of a member list', () => {
	const sockets: Array<ReturnType<typeof makeSocket>> = []
	const stores: (() => void)[] = []

	afterEach(async () => {
		while (sockets.length) await sockets.pop()!.destroy()
		for (const close of stores.splice(0)) close()
	})

	const connect = async (
		contacts: number,
		{
			atomic = true,
			shared = false,
			cached = false,
			keys,
			...config
		}: Partial<SocketConfig> & { atomic?: boolean; shared?: boolean; cached?: boolean; keys?: SignalKeyStore } = {}
	) => {
		const store = await makeStore(contacts, atomic, shared)
		stores.push(store.close)
		const creds = initAuthCreds()
		creds.me = { id: '5511999999999:1@s.whatsapp.net', name: 'Me' }
		const sock = makeSocket({
			...DEFAULT_CONNECTION_CONFIG,
			auth: { creds, keys: keys ?? (cached ? makeCacheableSignalKeyStore(store.keys, logger) : store.keys) },
			logger,
			autoConnect: false,
			defaultQueryTimeoutMs: 50,
			transactionOpts: { maxCommitRetries: 1, delayBetweenTriesMs: 0 },
			...config
		})
		sockets.push(sock)
		return { sock, ...store }
	}

	const expectMoved = (data: Record<string, Record<string, unknown>>, i: number) => {
		expect(data['lid-mapping']).toMatchObject({ [pnRow(i)]: lidRow(i), [`${lidRow(i)}_reverse`]: pnRow(i) })
		expect(data.session![sessionAtLid(i)]).toBeDefined()
		expect(data.session![`${pnRow(i)}.0`]).toBeUndefined()
	}

	it.each(['set', 'del'])('evicts both contacts when cache.%s rejects after the commit', async method => {
		const { keys, data } = await connect(2)
		const ids = [0, 1].map(i => `${pnRow(i)}.0`)
		const values = new Map<string, unknown>()
		let armed = false
		const rejectOnce = (op: string, key: string) => {
			if (armed && op === method && key.startsWith('session.')) {
				armed = false
				throw new Error('cache unavailable')
			}
		}

		const cached = makeCacheableSignalKeyStore(keys, logger, {
			get: <T>(key: string) => values.get(key) as T | undefined,
			set: async (key, value) => {
				rejectOnce('set', key)
				values.set(key, value)
			},
			del: async key => {
				rejectOnce('del', key)
				values.delete(key)
			},
			flushAll: () => values.clear()
		})
		const { sock } = await connect(0, { keys: cached })
		expect(Object.keys(await cached.get('session', ids))).toHaveLength(2)
		armed = true
		await expect(sock.learnLIDMappings([pair(0), pair(1)])).rejects.toThrow('cache unavailable')
		expectMoved(data, 0)
		expectMoved(data, 1)
		expect(await cached.get('session', ids)).toEqual({})
	})

	it('removes the old pair when another socket on the same store changes one while the list is read', async () => {
		const { sock, data, hooks, keys } = await connect(0)
		const { sock: other } = await connect(0, { keys })
		let changed = false
		hooks.afterGet = async type => {
			// the new pairs are found, now it is looked up who has a session
			if (type !== 'session' || changed) return
			changed = true
			await other.signalRepository.lidMapping.storeLIDPNMappings([pair(0, 9)])
		}

		await sock.learnLIDMappings([pair(0), pair(1)])
		expect(changed).toBe(true)
		expect(data['lid-mapping']).toEqual({
			[pnRow(0)]: lidRow(0),
			[`${lidRow(0)}_reverse`]: pnRow(0),
			[pnRow(1)]: lidRow(1),
			[`${lidRow(1)}_reverse`]: pnRow(1)
		})
	})

	it('moves the sessions of a list with few writes', async () => {
		const { sock, data, writes } = await connect(100)
		// half of the list has no session
		await sock.learnLIDMappings(Array.from({ length: 200 }, (_, i) => pair(i)))

		for (let i = 0; i < 100; i++) expectMoved(data, i)
		expect(Object.keys(data['lid-mapping']!)).toHaveLength(400)
		expect(writes.length).toBeLessThanOrEqual(5)
	})

	it.each([
		{ shared: false, cached: true },
		{ shared: true, cached: false },
		{ shared: true, cached: true }
	])('moves them in groups too with %j, and finds a pair that changes later', async options => {
		const { sock, data, writes } = await connect(100, options)
		await sock.learnLIDMappings(Array.from({ length: 100 }, (_, i) => pair(i)))

		for (let i = 0; i < 100; i++) expectMoved(data, i)
		expect(writes.length).toBeLessThanOrEqual(5)

		await sock.learnLIDMappings([pair(0, 300), pair(1)])
		expect(data['lid-mapping']).toMatchObject({ [pnRow(0)]: lidRow(300), [`${lidRow(300)}_reverse`]: pnRow(0) })
		expect(data['lid-mapping']![`${lidRow(0)}_reverse`]).toBeUndefined()
	})

	it('moves contacts separately when the lock manager cannot tell whether a record is free', async () => {
		const { sock, data, writes } = await connect(2)
		const locks = locksOf.get(sock.authState.keys)!
		Reflect.deleteProperty(locks, 'isFree')

		await sock.learnLIDMappings([pair(0), pair(1)])
		expectMoved(data, 0)
		expectMoved(data, 1)
		expect(writes.filter(write => write.session)).toHaveLength(2)
	})

	it('moves one contact at a time in a store that may save a part', async () => {
		const { sock, data, writes } = await connect(40, { atomic: false })
		await sock.learnLIDMappings(Array.from({ length: 40 }, (_, i) => pair(i)))

		for (let i = 0; i < 40; i++) expectMoved(data, i)
		for (const { session } of writes) expect(Object.keys(session ?? {}).length).toBeLessThanOrEqual(2)
	})

	it('saves a moved session and its pair with the same write', async () => {
		const { sock, writes } = await connect(40)
		await sock.learnLIDMappings(Array.from({ length: 40 }, (_, i) => pair(i)))

		for (const write of writes.filter(({ session }) => session)) {
			const moved = Object.keys(write.session!).filter(id => id.endsWith('_1.0'))
			const saved = Object.keys(write['lid-mapping'] ?? {}).filter(id => id.endsWith('_reverse'))
			expect(saved.map(id => id.replace('_reverse', '_1.0')).sort()).toEqual(moved.sort())
		}
	})

	it('goes on with the others while somebody uses one contact', async () => {
		const { sock, data } = await connect(70)
		const busy = signal()
		const busyOne = 31
		const using = sock.authState.keys.transactWith!(
			{ records: [{ type: 'session', id: `${pnRow(busyOne)}.0` }] },
			() => busy.promise
		)
		const learning = sock.learnLIDMappings(Array.from({ length: 70 }, (_, i) => pair(i)))
		await settle()

		for (let i = 0; i < 70; i++) if (i !== busyOne) expectMoved(data, i)
		// and what is waiting for that contact doesn't keep others from saving pairs
		await sock.signalRepository.lidMapping.storeLIDPNMappings([pair(500)])
		expect(data['lid-mapping']![pnRow(500)]).toBe(lidRow(500))

		busy.done()
		await Promise.all([using, learning])
		expectMoved(data, busyOne)
	})

	it.each(['a contact', 'the pairs'])(
		'finishes when an app holds %s and then wants a contact of the list',
		async held => {
			const { sock, data } = await connect(3)
			const { keys } = sock.authState
			const record = (i: number) => ({ records: [{ type: 'session' as const, id: `${pnRow(i)}.0` }] })
			const holding = signal()
			const work = async () => {
				await holding.promise
				await keys.transactWith!(record(0), async () => {})
			}

			const app = held === 'a contact' ? keys.transactWith!(record(1), work) : keys.transaction(work, 'lid-mapping')
			const learning = sock.learnLIDMappings([pair(0), pair(1), pair(2)])
			await settle()
			holding.done()
			await Promise.all([app, learning])
			for (let i = 0; i < 3; i++) expectMoved(data, i)
		}
	)

	it('does not bring back a session that is deleted while the list is read', async () => {
		const { sock, data, hooks } = await connect(3)
		let deleted = false
		hooks.afterGet = async type => {
			if (type !== 'session' || deleted) return
			deleted = true
			await sock.authState.keys.set({ session: { [`${pnRow(1)}.0`]: null } })
		}

		await sock.learnLIDMappings([pair(0), pair(1), pair(2)])
		expect(deleted).toBe(true)
		expect(data.session![sessionAtLid(1)]).toBeUndefined()
		expectMoved(data, 0)
		expectMoved(data, 2)
	})

	it('moves the sessions of a device that is added while the list is read', async () => {
		const { sock, data, hooks } = await connect(3)
		const { keys } = sock.authState
		let lists = 0
		hooks.afterGet = async type => {
			// the first read finds who has a session, the second plans what to move
			if (type !== 'device-list' || ++lists !== 2) return
			await keys.set({ session: { [`${pnRow(1)}.7`]: openSession() }, 'device-list': { [pnRow(1)]: ['0', '7'] } })
		}

		await sock.learnLIDMappings([pair(0), pair(1), pair(2)])
		for (let i = 0; i < 3; i++) expectMoved(data, i)
		expect(data.session![`${lidRow(1)}_1.7`]).toBeDefined()
		expect(data.session![`${pnRow(1)}.7`]).toBeUndefined()
	})

	it('holds no contact while it waits to save pairs', async () => {
		const { sock, data } = await connect(3)
		const busy = signal()
		const saving = sock.authState.keys.transaction(() => busy.promise, 'lid-mapping')
		const learning = sock.learnLIDMappings([pair(0), pair(1), pair(2)])
		await settle()

		let used = false
		const using = sock.authState.keys.transactWith!(
			{ records: [{ type: 'session', id: `${pnRow(1)}.0` }] },
			async () => {
				used = true
			}
		)
		await settle()
		expect(used).toBe(true)

		busy.done()
		await Promise.all([saving, learning, using])
		for (let i = 0; i < 3; i++) expectMoved(data, i)
	})

	it('finishes while others keep saving pairs', async () => {
		const { sock, data } = await connect(5)
		let stop = false
		const { lidMapping } = sock.signalRepository
		const others = [600, 700, 800].map(async from => {
			for (let i = 0; !stop && i < 90; i++) await lidMapping.storeLIDPNMappings([pair(from + i)])
			return stop
		})
		await sock.learnLIDMappings(Array.from({ length: 5 }, (_, i) => pair(i)))
		stop = true

		expect(await Promise.all(others)).toEqual([true, true, true])
		for (let i = 0; i < 5; i++) expectMoved(data, i)
	})

	it('keeps the last pair when a list has several for one contact', async () => {
		const { sock, data } = await connect(4)
		await sock.learnLIDMappings([pair(0, 10), pair(1, 11), pair(2, 11), pair(0, 12), pair(3)])

		expect(data['lid-mapping']).toEqual({
			[pnRow(0)]: lidRow(12),
			[`${lidRow(12)}_reverse`]: pnRow(0),
			[pnRow(2)]: lidRow(11),
			[`${lidRow(11)}_reverse`]: pnRow(2),
			[pnRow(3)]: lidRow(3),
			[`${lidRow(3)}_reverse`]: pnRow(3)
		})
		expect(data.session![sessionAtLid(3)]).toBeDefined()
	})

	it('changes neither session nor pair when the write fails, and does both later', async () => {
		const { sock, data, hooks } = await connect(3)
		const received: LIDMapping[] = []
		sock.ev.on('lid-mapping.update', mapping => received.push(mapping))
		hooks.beforeSet = update => {
			if (update['lid-mapping']) throw new Error('disk full')
		}

		await expect(sock.learnLIDMappings([pair(0), pair(1), pair(2)])).rejects.toThrow('disk full')
		expect(data['lid-mapping']).toEqual({})
		for (let i = 0; i < 3; i++) expect(data.session![`${pnRow(i)}.0`]).toBeDefined()
		expect(received).toEqual([])

		hooks.beforeSet = undefined
		await sock.learnLIDMappings([pair(0), pair(1), pair(2)])
		for (let i = 0; i < 3; i++) expectMoved(data, i)
		expect(received).toEqual([pair(0), pair(1), pair(2)])
	})

	it('tells about a pair only once pair and session are saved', async () => {
		const { sock, data } = await connect(40)
		const early: LIDMapping[] = []
		let told = 0
		sock.ev.on('lid-mapping.update', mapping => {
			told++
			const user = mapping.pn.split('@')[0]!
			if (data['lid-mapping']![user] !== mapping.lid.split('@')[0] || data.session![`${user}.0`]) early.push(mapping)
		})
		await sock.learnLIDMappings(Array.from({ length: 60 }, (_, i) => pair(i)))
		expect(told).toBe(60)
		expect(early).toEqual([])
	})

	it.each(['migrateSession', 'storeLIDPNMappings'] as const)("calls an app's own %s for each contact", async name => {
		const moved: string[] = []
		const saved: LIDMapping[] = []
		const { sock, data } = await connect(3, {
			makeSignalRepository: (...args): SignalRepositoryWithLIDStore => {
				const repository = DEFAULT_CONNECTION_CONFIG.makeSignalRepository(...args)
				if (name === 'storeLIDPNMappings') {
					const { lidMapping } = repository
					const save = lidMapping.storeLIDPNMappings.bind(lidMapping)
					lidMapping.storeLIDPNMappings = async (pairs, options) => {
						if (pairs.length === 1) saved.push(...pairs)
						return save(pairs, options)
					}

					return repository
				}

				return {
					...repository,
					migrateSession: async (from, to) => {
						moved.push(from)
						return repository.migrateSession(from, to)
					}
				}
			}
		})
		await sock.learnLIDMappings([pair(0), pair(1), pair(2)])
		if (name === 'migrateSession') expect(moved).toEqual([pn(0), pn(1), pn(2)])
		else expect(saved).toEqual([pair(0), pair(1), pair(2)])
		for (let i = 0; i < 3; i++) expectMoved(data, i)
	})

	it('calls an own storeLIDPNMappings on the class for each contact', async () => {
		const saved: LIDMapping[] = []
		const { storeLIDPNMappings } = LIDMappingStore.prototype
		const replaced = jest.spyOn(LIDMappingStore.prototype, 'storeLIDPNMappings').mockImplementation(async function (
			this: InstanceType<typeof LIDMappingStore>,
			pairs
		) {
			if (pairs.length === 1) saved.push(...pairs)
			return storeLIDPNMappings.call(this, pairs, { emit: false })
		})
		try {
			const { sock, data } = await connect(3)
			const received: LIDMapping[] = []
			sock.ev.on('lid-mapping.update', mapping => received.push(mapping))
			await sock.learnLIDMappings([pair(0), pair(1), pair(2)])

			expect(saved).toEqual([pair(0), pair(1), pair(2)])
			expect(received).toEqual([])
			for (let i = 0; i < 3; i++) expectMoved(data, i)
		} finally {
			replaced.mockRestore()
		}
	})
})
