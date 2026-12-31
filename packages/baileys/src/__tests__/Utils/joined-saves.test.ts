import { jest } from '@jest/globals'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import P from 'pino'
import { makeLibSignalRepository } from '../../Signal/libsignal'
import type { SignalDataSet, SignalDataTypeMap, SignalKeyStore } from '../../Types'
import { addTransactionCapability, initAuthCreds, makeCacheableSignalKeyStore } from '../../Utils/auth-utils'
import { generateSignalPubKey } from '../../Utils/crypto'
import { canJoinSaves, joinSaves } from '../../Utils/joined-saves'
import { sqliteDriverLoaders, useSqliteAuthState } from '../../Utils/use-sqlite-auth-state'

const logger = P({ level: 'silent' })
const bytes = (fill: number) => new Uint8Array(8).fill(fill)
const nextEvent = () => new Promise<void>(resolve => setImmediate(resolve))
const idsOf = (data: SignalDataSet) => Object.values(data).flatMap(records => Object.keys(records))

/** Keys in memory. `sets` has the record IDs of each `set()`, and `save` decides when and whether one succeeds. */
const makeStore = () => {
	const rows = new Map<string, unknown>()
	const sets: string[][] = []
	const control: { save: (data: SignalDataSet) => Promise<void> } = { save: async () => {} }
	const store: SignalKeyStore = {
		get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) =>
			Object.fromEntries(
				ids.filter(id => rows.has(`${type}/${id}`)).map(id => [id, rows.get(`${type}/${id}`) as SignalDataTypeMap[T]])
			),
		set: async data => {
			sets.push(idsOf(data))
			await control.save(data)
			for (const [type, records] of Object.entries(data)) {
				for (const [id, value] of Object.entries(records)) rows.set(`${type}/${id}`, value)
			}
		}
	}
	return { store, rows, sets, control }
}

/** Like the one that `better-sqlite3` and `bun:sqlite` give when another process writes to the file. */
const lockedError = () => Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' })

const RETRIES = { maxCommitRetries: 2, delayBetweenTriesMs: 1 }
const withTransactions = (store: SignalKeyStore) => addTransactionCapability(store, logger, RETRIES)
type Keys = ReturnType<typeof withTransactions>

/**
 * Holds the pauses before the next tries, as real timers only end together if they started in the same millisecond.
 * `end` waits for `count` pauses, then ends them at the same moment.
 */
const holdPauses = () => {
	const pauses: (() => void)[] = []
	jest.spyOn(globalThis, 'setTimeout').mockImplementation(((onEnd: () => void) => {
		pauses.push(onEnd)
	}) as unknown as typeof setTimeout)
	return {
		pauses,
		end: async (count: number) => {
			for (let i = 0; pauses.length < count && i < 100; i++) await nextEvent()
			expect(pauses.length).toBeGreaterThanOrEqual(count)
			for (const onEnd of pauses.splice(0, count)) onEnd()
		}
	}
}

/** Changes one session the way encrypting for a device does. */
const saveSession = (keys: Keys, id: string, fill = 1) =>
	keys.transactWith({ records: [{ type: 'session', id }] }, async () => {
		await keys.get('session', [id])
		await keys.set({ session: { [id]: bytes(fill) } })
		return id
	})

describe('saves of one moment in joinSaves', () => {
	afterEach(() => {
		jest.restoreAllMocks()
	})

	it('are joined, and each transaction ends after them', async () => {
		const { store, sets, control } = makeStore()
		let finish!: () => void
		control.save = () => new Promise(resolve => (finish = resolve))
		const keys = withTransactions(canJoinSaves(store))
		const ended: string[] = []
		const all = joinSaves(() =>
			Promise.all(['a', 'b', 'c'].map(id => saveSession(keys, id).then(() => ended.push(id))))
		)
		await nextEvent()
		expect(sets).toEqual([['a', 'b', 'c']])
		await nextEvent()
		expect(ended).toEqual([])
		finish()
		await all
		expect(ended).toEqual(['a', 'b', 'c'])
	})

	it('wait for no other event', async () => {
		const { store, sets } = makeStore()
		const keys = withTransactions(canJoinSaves(store))
		const order: string[] = []
		await joinSaves(async () => {
			const later = nextEvent().then(async () => {
				order.push('next event')
				await saveSession(keys, 'b')
			})
			await saveSession(keys, 'a').then(() => order.push('a saved'))
			await later
		})
		expect(order).toEqual(['a saved', 'next event'])
		expect(sets).toEqual([['a'], ['b']])
	})

	it('never hold two changes of a record that both transactions lock', async () => {
		const { store, sets, rows } = makeStore()
		const keys = withTransactions(canJoinSaves(store))
		const add = () =>
			keys.transactWith({ records: [{ type: 'session', id: 'a' }] }, async () => {
				const { a } = await keys.get('session', ['a'])
				await keys.set({ session: { a: bytes((a?.[0] ?? 0) + 1) } })
			})
		await joinSaves(() => Promise.all([add(), add(), saveSession(keys, 'b'), add()]))
		expect(sets).toEqual([['a', 'b'], ['a'], ['a']])
		expect(rows.get('session/a')).toEqual(bytes(3))
	})

	it('leave out `transaction()`, so a plain `set()` that comes later is also saved later', async () => {
		const { store, sets, rows } = makeStore()
		const keys = withTransactions(canJoinSaves(store))
		await joinSaves(async () => {
			let isDone = false
			const first = keys.transaction(async () => {
				await keys.set({ session: { a: bytes(1) } })
				isDone = true
			}, 'any')
			while (!isDone) await null
			// let its save start, but no other event
			for (let i = 0; i < 20; i++) await null
			await keys.set({ session: { a: bytes(2) } })
			await first
		})
		expect(sets).toEqual([['a'], ['a']])
		expect(rows.get('session/a')).toEqual(bytes(2))
	})

	it('are made one by one if the joined one fails, so a bad change fails alone', async () => {
		const { store, sets, control, rows } = makeStore()
		control.save = async data => {
			if (idsOf(data).includes('bad')) throw new Error('refused')
		}

		const keys = withTransactions(canJoinSaves(store))
		const results = await joinSaves(() => Promise.allSettled(['a', 'bad', 'c'].map(id => saveSession(keys, id))))
		expect(results.map(({ status }) => status)).toEqual(['fulfilled', 'rejected', 'fulfilled'])
		expect((results[1] as PromiseRejectedResult).reason).toEqual(new Error('refused'))
		expect(sets).toEqual([['a', 'bad', 'c'], ['a'], ['bad'], ['c'], ['bad']])
		expect([...rows.keys()]).toEqual(['session/a', 'session/c'])
	})

	it('wait for a locked database once, and are tried again together', async () => {
		const { store, sets, control, rows } = makeStore()
		control.save = async () => {
			if (sets.length < 2) throw lockedError()
		}

		const keys = withTransactions(canJoinSaves(store))
		const { pauses, end } = holdPauses()
		const all = joinSaves(() => Promise.all(['a', 'b', 'c'].map(id => saveSession(keys, id))))
		await end(3)
		await all
		expect(pauses).toEqual([])
		expect(sets).toEqual([
			['a', 'b', 'c'],
			['a', 'b', 'c']
		])
		expect([...rows.keys()]).toEqual(['session/a', 'session/b', 'session/c'])
	})

	it('take one save more, and lose nothing, if the pause of one of them ends before the others', async () => {
		const { store, sets, control, rows } = makeStore()
		control.save = async () => {
			if (sets.length < 2) throw lockedError()
		}

		const keys = withTransactions(canJoinSaves(store))
		const { pauses, end } = holdPauses()
		const all = joinSaves(() => Promise.all(['a', 'b', 'c'].map(id => saveSession(keys, id, id.charCodeAt(0)))))
		await end(1)
		for (let i = 0; sets.length < 2 && i < 100; i++) await nextEvent()
		expect(sets).toEqual([['a', 'b', 'c'], ['a']])
		await end(2)
		expect(await all).toEqual(['a', 'b', 'c'])
		expect(pauses).toEqual([])
		expect(sets).toEqual([['a', 'b', 'c'], ['a'], ['b', 'c']])
		expect(Object.fromEntries(rows)).toEqual({ 'session/a': bytes(97), 'session/b': bytes(98), 'session/c': bytes(99) })
	})

	it('fail together if the database stays locked', async () => {
		const { store, sets, control } = makeStore()
		control.save = async () => {
			throw lockedError()
		}

		const keys = withTransactions(canJoinSaves(store))
		const { pauses, end } = holdPauses()
		const all = joinSaves(() => Promise.allSettled(['a', 'b'].map(id => saveSession(keys, id))))
		await end(2)
		expect((await all).map(({ status }) => status)).toEqual(['rejected', 'rejected'])
		expect(pauses).toEqual([])
		expect(sets).toEqual([
			['a', 'b'],
			['a', 'b']
		])
	})

	it('wait only once, too, if the database gets locked while they are made one by one', async () => {
		const { store, sets, control, rows } = makeStore()
		control.save = async data => {
			const ids = idsOf(data)
			if (sets.length === 3) throw lockedError()
			if (ids.length > 1 && ids.includes('bad')) throw new Error('refused')
		}

		const keys = withTransactions(canJoinSaves(store))
		const { end } = holdPauses()
		const all = joinSaves(() => Promise.all(['a', 'b', 'c', 'bad'].map(id => saveSession(keys, id))))
		await end(3)
		await all
		expect(sets.slice(0, 3)).toEqual([['a', 'b', 'c', 'bad'], ['a'], ['b']])
		// the others were not tried while it was locked
		expect(sets[3]).toEqual(['b', 'c', 'bad'])
		expect([...rows.keys()].sort()).toEqual(['session/a', 'session/b', 'session/bad', 'session/c'])
	})

	it('have as many tries each as without joining if every one fails', async () => {
		const attempts = async (mark: boolean) => {
			const { store, sets, control } = makeStore()
			control.save = async () => {
				throw new Error('disk full')
			}

			const keys = withTransactions(mark ? canJoinSaves(store) : store)
			const results = await joinSaves(() => Promise.allSettled(['a', 'b'].map(id => saveSession(keys, id))))
			expect(results.map(result => (result as PromiseRejectedResult).reason.message)).toEqual([
				'disk full',
				'disk full'
			])
			return sets.filter(ids => ids.length === 1)
		}

		expect(await attempts(true)).toEqual(await attempts(false))
	})

	it('stay apart for a store of the app, also one around a store that can join them', async () => {
		const own = makeStore()
		const wrapped = makeStore()
		const inner = canJoinSaves(wrapped.store)
		for (const [store, sets] of [
			[own.store, own.sets],
			[makeCacheableSignalKeyStore(own.store, logger), own.sets],
			[{ ...inner }, wrapped.sets],
			[{ get: inner.get, set: data => inner.set(data) }, wrapped.sets]
		] as [SignalKeyStore, string[][]][]) {
			sets.length = 0
			const keys = withTransactions(store)
			await joinSaves(() => Promise.all([saveSession(keys, 'a', 2), saveSession(keys, 'b', 2)]))
			expect(sets).toEqual([['a'], ['b']])
		}
	})

	it.each(['directly', 'behind the built-in cache'])(
		'stay apart once an app has replaced `set()` of the store, %s',
		async where => {
			const { store, sets } = makeStore()
			const marked = canJoinSaves(store)
			const keys = withTransactions(where === 'directly' ? marked : makeCacheableSignalKeyStore(marked, logger))
			const both = () => joinSaves(() => Promise.all([saveSession(keys, 'a'), saveSession(keys, 'b')]))
			await both()
			expect(sets.splice(0)).toEqual([['a', 'b']])

			const { set } = store
			store.set = data => set(data)
			await both()
			expect(sets).toEqual([['a'], ['b']])
		}
	)

	it('stay apart outside of it, and from those of another one', async () => {
		const { store, sets } = makeStore()
		const keys = withTransactions(canJoinSaves(store))
		await Promise.all([
			saveSession(keys, 'a'),
			saveSession(keys, 'b'),
			joinSaves(() => Promise.all([saveSession(keys, 'c'), saveSession(keys, 'd')])),
			joinSaves(() => Promise.all([saveSession(keys, 'e'), saveSession(keys, 'f')]))
		])
		expect(sets).toEqual([['a'], ['b'], ['c', 'd'], ['e', 'f']])
	})

	it('are also joined through makeCacheableSignalKeyStore', async () => {
		const { store, sets } = makeStore()
		const keys = withTransactions(makeCacheableSignalKeyStore(canJoinSaves(store), logger))
		await joinSaves(() => Promise.all([saveSession(keys, 'a'), saveSession(keys, 'b')]))
		expect(sets).toEqual([['a', 'b']])
		expect(await keys.get('session', ['a', 'b'])).toEqual({ a: bytes(1), b: bytes(1) })
	})

	it('stay apart with a cache that was passed in, so one record it is slow for holds up no other', async () => {
		const { store, sets } = makeStore()
		const values = new Map<string, unknown>()
		let goOn = () => {}

		const slow = new Promise<void>(resolve => (goOn = resolve))
		const cache = {
			get: async <T>(key: string) => values.get(key) as T,
			set: async (key: string, value: unknown) => {
				if (key === 'session.a') await slow
				values.set(key, value)
			},
			del: async (key: string) => void values.delete(key),
			flushAll: async () => values.clear()
		}
		const keys = withTransactions(makeCacheableSignalKeyStore(canJoinSaves(store), logger, cache))
		const saved: string[] = []
		const both = joinSaves(() =>
			Promise.all(['a', 'b'].map(id => saveSession(keys, id).then(() => void saved.push(id))))
		)
		await nextEvent()
		expect([sets, saved]).toEqual([[['a'], ['b']], ['b']])
		goOn()
		await both
		expect(saved).toEqual(['b', 'a'])
	})
})

const driver = process.versions.bun ? 'bun:sqlite' : 'better-sqlite3'

describe('sessions in useSqliteAuthState', () => {
	const load = sqliteDriverLoaders[driver]
	let dir: string
	let transactions: number

	beforeEach(async () => {
		dir = await fs.mkdtemp(join(tmpdir(), 'baileys-joined-'))
		transactions = 0
		const Database = (await load()) as unknown as new (path: string) => {
			exec(sql: string): unknown
			transaction(run: (arg: unknown) => void): { immediate(arg: unknown): void }
		}
		class Counting extends Database {
			override exec(sql: string) {
				if (sql.startsWith('BEGIN')) transactions++
				return super.exec(sql)
			}

			override transaction(run: (arg: unknown) => void) {
				const { immediate } = super.transaction(run)
				return {
					immediate: (arg: unknown) => {
						transactions++
						return immediate(arg)
					}
				}
			}
		}
		Object.assign(sqliteDriverLoaders, { [driver]: async () => Counting })
	})

	afterEach(async () => {
		Object.assign(sqliteDriverLoaders, { [driver]: load })
		await fs.rm(dir, { recursive: true, force: true })
	})

	const open = async (name: string) => useSqliteAuthState({ dbPath: join(dir, name) })

	it('are saved in one transaction for all devices, each before its ciphertext is given out', async () => {
		const auth = await open('me.db')
		const other = await open('me.db')
		const creds = initAuthCreds()
		const me = makeLibSignalRepository({ creds, keys: withTransactions(auth.state.keys) }, logger)
		const peers = Array.from({ length: 40 }, (_, i) => {
			const peerCreds = initAuthCreds()
			const jid = `20000000${1000 + i}:3@lid`
			const repository = makeLibSignalRepository(
				{ creds: peerCreds, keys: withTransactions(makeStore().store) },
				logger
			)
			return { jid, repository, creds: peerCreds }
		})
		for (const { jid, creds: peer } of peers) {
			const { public: publicKey } = peer.signedPreKey.keyPair
			await me.injectE2ESession({
				jid,
				session: {
					registrationId: peer.registrationId,
					identityKey: generateSignalPubKey(peer.signedIdentityKey.public),
					signedPreKey: {
						keyId: peer.signedPreKey.keyId,
						publicKey: generateSignalPubKey(publicKey),
						signature: peer.signedPreKey.signature
					}
				}
			})
		}

		const ids: string[] = []
		for await (const id of other.state.keys.listIds!('session')) ids.push(id)
		const before = await other.state.keys.get('session', ids)
		transactions = 0
		await joinSaves(() =>
			Promise.all(
				peers.map(async ({ jid, repository }) => {
					const sent = await me.encryptMessage({ jid, data: Buffer.from(`for ${jid}`) })
					// read through another connection, so this is what a restart would find
					const id = ids.find(id => id.startsWith(jid.split(':')[0]!))!
					const { [id]: saved } = await other.state.keys.get('session', [id])
					expect(saved).not.toEqual(before[id])
					const plain = await repository.decryptMessage({ jid: '100000000001:1@lid', ...sent })
					expect(Buffer.from(plain).toString()).toBe(`for ${jid}`)
				})
			)
		)
		expect(transactions).toBe(1)
		auth.close()
		other.close()
	})

	it('are saved for the other devices when one of them has a value that SQLite refuses', async () => {
		const auth = await open('one-bad.db')
		const keys = withTransactions(auth.state.keys)
		const circular: Record<string, unknown> = {}
		circular.self = circular
		const results = await joinSaves(() =>
			Promise.allSettled([
				saveSession(keys, 'a'),
				keys.transactWith({ records: [{ type: 'session', id: 'bad' }] }, async () =>
					keys.set({ session: { bad: circular as unknown as Uint8Array } })
				),
				saveSession(keys, 'c')
			])
		)
		expect(results.map(({ status }) => status)).toEqual(['fulfilled', 'rejected', 'fulfilled'])
		expect(Object.keys(await auth.state.keys.get('session', ['a', 'bad', 'c']))).toEqual(['a', 'c'])
		auth.close()
	})
})

const isAvailable = (name: 'node:sqlite') =>
	sqliteDriverLoaders[name]().then(
		() => true,
		() => false
	)
const drivers = [driver, ...((await isAvailable('node:sqlite')) ? ['node:sqlite' as const] : [])] as const

describe.each(drivers)('joined saves with the errors of %s', name => {
	type Database = { exec(sql: string): unknown; close(): unknown }
	let dir: string
	let database: Database
	let other: Database
	let sets: string[][]
	let keys: Keys
	let get: SignalKeyStore['get']

	beforeEach(async () => {
		dir = await fs.mkdtemp(join(tmpdir(), 'baileys-joined-'))
		const Driver = (await sqliteDriverLoaders[name]()) as unknown as new (path: string) => Database
		database = new Driver(join(dir, 'me.db'))
		const { state } = await useSqliteAuthState({ dbPath: join(dir, 'me.db'), database: database as never })
		database.exec('PRAGMA busy_timeout = 20')
		other = new Driver(join(dir, 'me.db'))
		sets = []
		const inner = state.keys
		get = inner.get
		const set: SignalKeyStore['set'] = data => {
			sets.push(idsOf(data))
			return inner.set(data)
		}

		keys = withTransactions(canJoinSaves({ ...inner, set }, inner))
	})

	afterEach(async () => {
		jest.restoreAllMocks()
		other.close()
		database.close()
		await fs.rm(dir, { recursive: true, force: true })
	})

	it('wait once for another connection that writes, and are tried again together', async () => {
		other.exec('BEGIN IMMEDIATE')
		const { end } = holdPauses()
		const all = joinSaves(() => Promise.all(['a', 'b', 'c'].map(id => saveSession(keys, id))))
		for (let i = 0; !sets.length && i < 100; i++) await nextEvent()
		other.exec('ROLLBACK')
		await end(3)
		await all
		expect(sets).toEqual([
			['a', 'b', 'c'],
			['a', 'b', 'c']
		])
		expect(Object.keys(await get('session', ['a', 'b', 'c']))).toEqual(['a', 'b', 'c'])
	})

	it('reach the other devices when a trigger refuses one with a message that sounds like a lock', async () => {
		database.exec(`CREATE TRIGGER refuse BEFORE INSERT ON signal_keys WHEN NEW.id = 'bad'
			BEGIN SELECT RAISE(ABORT, 'session blocked: database is locked'); END`)
		const results = await joinSaves(() => Promise.allSettled(['a', 'bad', 'c'].map(id => saveSession(keys, id))))
		expect(results.map(({ status }) => status)).toEqual(['fulfilled', 'rejected', 'fulfilled'])
		expect(sets).toEqual([['a', 'bad', 'c'], ['a'], ['bad'], ['c'], ['bad']])
		expect(Object.keys(await get('session', ['a', 'bad', 'c']))).toEqual(['a', 'c'])
	})
})
