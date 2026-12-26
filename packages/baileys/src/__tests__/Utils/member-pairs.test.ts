/** The one-step save of new group members, over a store whose answers the test controls. */
import { jest } from '@jest/globals'
import P from 'pino'
import { LIDMappingStore } from '../../Signal/lid-mapping'
import type { SignalDataSet, SignalKeyStore } from '../../Types'
import { addTransactionCapability, makeCacheableSignalKeyStore } from '../../Utils/auth-utils'
import { type Member, memberInsert, watchSessions, withMemberInsert } from '../../Utils/member-pairs'
import { TtlCache } from '../../Utils/ttl-cache'

const logger = P({ level: 'silent' })
const nextPass = () => new Promise<void>(resolve => setImmediate(resolve))
const members = Array.from({ length: 16 }, (_, i) => ({ pnUser: String(100 + i), lidUser: String(900 + i) }))
const pairs = members.map(({ pnUser, lidUser }) => ({ pn: `${pnUser}@s.whatsapp.net`, lid: `${lidUser}@lid` }))

const makeStore = () => {
	const saved: Record<string, string> = {}
	/** what the next calls wait for, after they read and before they save */
	const wait = { get: nextPass, set: nextPass }
	const insert = jest.fn(async (list: readonly Member[]): Promise<Set<string> | undefined> => {
		for (const { pnUser, lidUser } of list) {
			saved[pnUser] = lidUser
			saved[`${lidUser}_reverse`] = pnUser
		}

		return new Set()
	})
	const store = {
		get: async (_type: string, ids: string[]) => {
			const found = Object.fromEntries(ids.filter(id => saved[id]).map(id => [id, saved[id]]))
			await wait.get()
			return found
		},
		set: async (data: SignalDataSet) => {
			await wait.set()
			for (const [id, value] of Object.entries(data['lid-mapping'] ?? {})) {
				if (value === null) delete saved[id]
				else saved[id] = value
			}
		}
	} as unknown as SignalKeyStore
	return { store: withMemberInsert(store, insert), saved, insert, wait }
}

const inTransactions = (store: SignalKeyStore, maxCommitRetries = 1) =>
	addTransactionCapability(store, logger, { maxCommitRetries, delayBetweenTriesMs: 1 })

const makeGate = () => {
	let open = () => {}

	const opened = new Promise<void>(resolve => (open = resolve))
	return { open: () => open(), opened }
}

describe('makeCacheableSignalKeyStore', () => {
	it('gives a cache that was passed in every pair, so it saves them with set', () => {
		const { store } = makeStore()
		const cache = new TtlCache<any>({ stdTTL: 60 })
		expect(memberInsert(makeCacheableSignalKeyStore(store, logger))).toBeDefined()
		expect(memberInsert(makeCacheableSignalKeyStore(store, logger, cache))).toBeUndefined()
		cache.close()
	})

	it('saves new members after the pairs that are being saved', async () => {
		const { store, insert, wait } = makeStore()
		const keys = makeCacheableSignalKeyStore(store, logger)
		const save = makeGate()
		wait.set = () => save.opened
		const saving = keys.set({ 'lid-mapping': { '1': '2' } })
		const inserting = memberInsert(keys)!(members)
		await nextPass()
		expect(insert).not.toHaveBeenCalled()
		save.open()
		await Promise.all([saving, inserting])
		expect(insert).toHaveBeenCalledTimes(1)
	})

	it('does not remember what it read before new members were saved', async () => {
		const { store, saved, wait } = makeStore()
		const keys = makeCacheableSignalKeyStore(store, logger)
		saved['100'] = '1'
		const read = makeGate()
		wait.get = () => read.opened
		const reading = keys.get('lid-mapping', ['100'])
		await nextPass()
		await memberInsert(keys)!(members)
		read.open()
		await reading
		expect(await keys.get('lid-mapping', ['100'])).toEqual({ '100': '900' })
	})
})

describe('addTransactionCapability', () => {
	it('leaves new members to the transaction they are saved in', async () => {
		const { store, insert } = makeStore()
		const keys = inTransactions(store)
		await keys.transaction(async () => {
			expect(await memberInsert(keys)!(members)).toBeUndefined()
		}, 'some-key')
		expect(insert).not.toHaveBeenCalled()
	})

	it('saves new members after a transaction that changes pairs', async () => {
		const { store, insert } = makeStore()
		const keys = inTransactions(store)
		const work = makeGate()
		const changing = keys.transaction(() => work.opened, 'lid-mapping')
		const inserting = memberInsert(keys)!(members)
		await nextPass()
		expect(insert).not.toHaveBeenCalled()
		work.open()
		await Promise.all([changing, inserting])
		expect(insert).toHaveBeenCalledTimes(1)
	})

	it('tries to save new members as often as a transaction', async () => {
		const { store, insert } = makeStore()
		insert.mockRejectedValueOnce(new Error('database is locked'))
		await expect(memberInsert(inTransactions(store, 2))!(members)).resolves.toEqual(new Set())
		expect(insert).toHaveBeenCalledTimes(2)
		insert.mockRejectedValueOnce(new Error('disk full'))
		await expect(memberInsert(inTransactions(store))!(members)).rejects.toThrow('disk full')
	})

	it('sees sessions that are saved without a transaction, until they are saved', async () => {
		const { store, wait } = makeStore()
		const keys = inTransactions(store)
		const save = makeGate()
		wait.set = () => save.opened
		const saving = keys.set({ session: { '100.0': new Uint8Array(1) }, 'device-list': { '100': ['0'] } })
		const nothing = async () => {}

		expect(await watchSessions(keys, nothing)).toEqual(new Set(['100']))
		save.open()
		await saving
		expect(await watchSessions(keys, nothing)).toEqual(new Set())
		wait.set = () => Promise.reject(new Error('disk full'))
		await expect(keys.set({ session: { '100.0': null } })).rejects.toThrow('disk full')
		expect(await watchSessions(keys, nothing)).toEqual(new Set())
	})

	it('stops watching sessions after a list, also after one that failed', async () => {
		const keys = inTransactions(makeStore().store)
		const records = [
			{ type: 'session', id: '100.0' },
			{ type: 'sender-key', id: '101.0' }
		] as const
		const change = () => keys.transactWith({ records }, async () => {})
		expect(await watchSessions(keys, change)).toEqual(new Set(['100']))
		await expect(watchSessions(keys, () => Promise.reject(new Error('disk full')))).rejects.toThrow('disk full')
		const add = jest.spyOn(Set.prototype, 'add')
		await change()
		const noted = add.mock.calls.filter(([value]) => value === '100')
		add.mockRestore()
		expect(noted).toEqual([])
	})

	it('keeps nothing per transaction while a list takes long', async () => {
		const keys = inTransactions(makeStore().store)
		const change = (id: string) => keys.transactWith({ records: [{ type: 'session', id }] }, async () => {})
		const add = jest.spyOn(Set.prototype, 'add')
		const users = await watchSessions(keys, async () => {
			for (let i = 0; i < 50; i++) await change('100.0')
			await change('101.0')
		})
		const sizes = add.mock.contexts.map(set => (set as Set<unknown>).size)
		add.mockRestore()
		expect(users).toEqual(new Set(['100', '101']))
		expect(Math.max(...sizes)).toBeLessThan(5)
	})
})

describe('LIDMappingStore', () => {
	const stores: LIDMappingStore[] = []
	afterEach(() => {
		for (const store of stores.splice(0)) store.close()
	})

	const setup = () => {
		const made = makeStore()
		const mapping = new LIDMappingStore(inTransactions(made.store), logger)
		stores.push(mapping)
		return { ...made, mapping }
	}

	it('saves new members in one step only when the caller says that this is safe', async () => {
		const { mapping, insert, saved } = setup()
		await mapping.storeLIDPNMappings(pairs)
		expect(insert).not.toHaveBeenCalled()
		expect(Object.keys(saved)).toHaveLength(32)

		const other = setup()
		await other.mapping.storeLIDPNMappings(pairs, { fresh: true })
		expect(other.insert.mock.calls).toEqual([[members.map(member => expect.objectContaining(member))]])
	})

	it('saves a list with a user that is not a number with set', async () => {
		const { mapping, insert, saved } = setup()
		await mapping.storeLIDPNMappings([...pairs, { pn: '1-2@s.whatsapp.net', lid: '3@lid' }], { fresh: true })
		expect(insert).not.toHaveBeenCalled()
		expect(saved['3_reverse']).toBe('1-2')
	})

	it('forgets the old LID of a member whose saved pair is gone', async () => {
		const { mapping, saved } = setup()
		await mapping.storeLIDPNMappings([{ pn: '100@s.whatsapp.net', lid: '1@lid' }])
		expect(await mapping.getPNForLID('1@lid')).toBe('100:0@s.whatsapp.net')
		for (const id of Object.keys(saved)) delete saved[id]
		await mapping.storeLIDPNMappings(pairs, { fresh: true })
		expect(await mapping.getPNForLID('1@lid')).toBeNull()
		expect(await mapping.getPNForLID('900@lid')).toBe('100:0@s.whatsapp.net')
	})
})
