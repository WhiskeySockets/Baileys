/**
 * The sessions of a contact move to the LID in the same save as the pair. A crash or a failed save in between would
 * leave sessions that nobody finds any more.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals'
import { AsyncLocalStorage } from 'async_hooks'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import P from 'pino'
import { makeLibSignalRepository } from '../../Signal/libsignal'
import type { AuthenticationState, SignalDataSet, SignalKeyStore } from '../../Types'
import { addTransactionCapability } from '../../Utils/auth-utils'
import { Curve, generateSignalPubKey } from '../../Utils/crypto'
import { useMultiFileAuthState } from '../../Utils/use-multi-file-auth-state'
import { useSqliteAuthState } from '../../Utils/use-sqlite-auth-state'

const logger = P({ level: 'silent' })
const COUNT = 60
const pnOf = (i: number) => `${4400000000 + i}@s.whatsapp.net`
const lidOf = (i: number) => `${5500000000 + i}@lid`
const pairs = Array.from({ length: COUNT }, (_, i) => ({ pn: pnOf(i), lid: lidOf(i) }))

/** How a store can be: failing to save some rows, or to read them. It counts the calls. */
type Faults = { set?: (data: SignalDataSet) => boolean; get?: (type: string, ids: string[]) => boolean }

const open = async (state: AuthenticationState, faults: Faults = {}) => {
	const reads: string[] = []
	const store: SignalKeyStore = {
		...state.keys,
		get: async (type, ids) => {
			reads.push(type)
			if (faults.get?.(type, ids)) throw new Error('cannot read')
			return state.keys.get(type, ids)
		},
		set: async data => {
			if (faults.set?.(data)) throw new Error('cannot save')
			await state.keys.set(data)
		}
	}
	const keys = addTransactionCapability(store, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
	return { keys, reads, repo: makeLibSignalRepository({ creds: state.creds, keys }, logger) }
}

const bundle = () => {
	const identity = Curve.generateKeyPair()
	const signedPreKey = Curve.generateKeyPair()
	const publicKey = generateSignalPubKey(signedPreKey.public)
	return {
		registrationId: 1,
		identityKey: generateSignalPubKey(identity.public),
		preKey: undefined as never,
		signedPreKey: { keyId: 1, publicKey, signature: Curve.sign(identity.private, publicKey) }
	}
}

const addSessions = async (state: AuthenticationState) => {
	const { repo } = await open(state)
	const session = bundle()
	for (const { pn } of pairs) await repo.injectE2ESession({ jid: pn, session })
}

const found = async (state: AuthenticationState) => {
	const { repo } = await open(state)
	const results = await Promise.all(pairs.map(({ pn }) => repo.validateSession(pn)))
	return results.filter(({ exists }) => exists).length
}

describe.each(['file', 'sqlite'])('saving many LID pairs of contacts with sessions (%s store)', kind => {
	let dir: string
	const closers: (() => void)[] = []
	beforeEach(async () => {
		dir = await fs.mkdtemp(join(tmpdir(), 'baileys-lid-'))
	})
	afterEach(async () => {
		jest.restoreAllMocks()
		for (const close of closers.splice(0)) close()
		await fs.rm(dir, { recursive: true, force: true })
	})

	/** what a process finds that was started just now */
	const load = async (): Promise<AuthenticationState> => {
		if (kind === 'file') return (await useMultiFileAuthState(dir)).state
		const store = await useSqliteAuthState({ dbPath: join(dir, 'auth.db') })
		await store.saveCreds()
		closers.push(store.close)
		return store.state
	}

	it('keeps every session findable when the pairs cannot be saved', async () => {
		await addSessions(await load())
		const { repo } = await open(await load(), { set: data => 'lid-mapping' in data })
		await expect(repo.lidMapping.storeLIDPNMappings(pairs)).rejects.toThrow('cannot save')
		expect(await found(await load())).toBe(COUNT)
	})

	it('saves sessions and pairs together, and a restart finds all of them', async () => {
		await addSessions(await load())
		const saves: string[][] = []
		const { repo } = await open(await load(), { set: data => !saves.push(Object.keys(data)) })
		await repo.lidMapping.storeLIDPNMappings(pairs)
		expect(saves.filter(types => types.includes('session') && !types.includes('lid-mapping'))).toEqual([])
		const state = await load()
		expect(await found(state)).toBe(COUNT)
		const rows = await state.keys.get('session', [`${4400000000}.0`, `${5500000000}_1.0`])
		expect(Object.keys(rows)).toEqual(['5500000000_1.0'])
	})

	it('saves the other pairs when the session of one contact cannot be read', async () => {
		await addSessions(await load())
		const { repo } = await open(await load(), {
			get: (type, ids) => type === 'session' && ids.includes('4400000007.0')
		})
		await expect(repo.lidMapping.storeLIDPNMappings(pairs)).rejects.toThrow('cannot read')
		const state = await load()
		const mapped = await state.keys.get(
			'lid-mapping',
			pairs.map(({ pn }) => pn.split('@')[0]!)
		)
		expect(Object.keys(mapped)).toHaveLength(COUNT - 1)
		expect(await found(state)).toBe(COUNT)
	})

	it('finds the session again when the store saved only a part of the move', async () => {
		await addSessions(await load())
		const state = await load()
		const row = '5500000007_1.0'
		// like a store that writes one record after the other and stops at the first that fails
		const keys = state.keys
		let fails = true
		const inParts: SignalKeyStore = {
			...keys,
			get: (type, ids) => keys.get(type, ids),
			set: async data => {
				for (const [type, records] of Object.entries(data)) {
					for (const [id, value] of Object.entries(records)) {
						if (fails && id === row) throw new Error('disk is full')
						await keys.set({ [type]: { [id]: value } })
					}
				}
			}
		}
		const { repo } = await open({ creds: state.creds, keys: inParts })
		await expect(repo.lidMapping.storeLIDPNMappings([pairs[7]!])).rejects.toThrow('disk is full')
		fails = false
		// also after a restart, which knows nothing of the attempt
		const next = await open(await load())
		await next.repo.lidMapping.storeLIDPNMappings([pairs[7]!])
		expect(await next.repo.validateSession(pnOf(7))).toEqual({ exists: true })
	})

	it('never leaves a session at the LID without its identity key', async () => {
		await addSessions(await load())
		const state = await load()
		const row = '5500000007_1.0'
		const keys = state.keys
		const inParts: SignalKeyStore = {
			...keys,
			get: (type, ids) => keys.get(type, ids),
			set: async data => {
				for (const [type, records] of Object.entries(data)) {
					for (const [id, value] of Object.entries(records)) {
						if (type === 'identity-key' && id === row) throw new Error('disk is full')
						await keys.set({ [type]: { [id]: value } })
					}
				}
			}
		}
		const { repo } = await open({ creds: state.creds, keys: inParts })
		await expect(repo.lidMapping.storeLIDPNMappings([pairs[7]!])).rejects.toThrow('disk is full')
		expect(await (await load()).keys.get('session', [row, '4400000007.0'])).toEqual({
			'4400000007.0': expect.anything()
		})
	})

	it.each(['4400000001.5_status', '4400000001_128.99', '4400000001_128.99_status'])(
		'moves %s when no list says which devices there are',
		async row => {
			const state = await load()
			await addSessions(state)
			const session = (await state.keys.get('session', ['4400000001.0']))['4400000001.0']!
			await state.keys.set({ session: { '4400000001.0': null, [row]: session } })
			const { repo } = await open(await load())
			await repo.lidMapping.storeLIDPNMappings([pairs[1]!])
			expect(await (await load()).keys.get('session', [row])).toEqual({})
		}
	)

	it('goes on at the LID when the session of a contact can never be read', async () => {
		await addSessions(await load())
		const { repo } = await open(await load(), {
			get: (type, ids) => type === 'session' && ids.includes('4400000007.0')
		})
		const learn = () => repo.lidMapping.storeLIDPNMappings([pairs[7]!])
		let now = 0
		jest.spyOn(performance, 'now').mockImplementation(() => now)
		// it may only have been busy, and then the session must not be left behind
		for (let i = 0; i < 5; i++) await expect(learn()).rejects.toThrow('cannot read')
		now += 30_000
		for (let i = 0; i < 5; i++) await expect(learn()).rejects.toThrow('cannot read')
		now += 30_000
		await learn()
		expect(await repo.lidMapping.getLIDForPN(pnOf(7))).toBe(lidOf(7))
		await repo.injectE2ESession({ jid: pnOf(7), session: bundle() })
		const message = await repo.encryptMessage({ jid: pnOf(7), data: Buffer.from('hi') })
		expect(message.type).toBe('pkmsg')
	})

	it('does not count failed reads of a session that could be read in between', async () => {
		await addSessions(await load())
		const failing = { get: true, set: false }
		const { repo } = await open(await load(), {
			get: type => type === 'session' && failing.get,
			set: () => failing.set
		})
		let now = 0
		jest.spyOn(performance, 'now').mockImplementation(() => now)
		const fails = async (error: string) => {
			await expect(repo.lidMapping.storeLIDPNMappings([pairs[7]!])).rejects.toThrow(error)
			now += 30_000
		}

		await fails('cannot read')
		await fails('cannot read')
		Object.assign(failing, { get: false, set: true })
		await fails('cannot save')
		Object.assign(failing, { get: true, set: false })
		await fails('cannot read')
		await fails('cannot read')
	})

	it('saves the pairs last, also in a transaction of the app that saved another one first', async () => {
		const state = await load()
		await addSessions(state)
		const saved: string[][] = []
		const { repo, keys } = await open(state, { set: data => !saved.push(Object.keys(data)) })
		await keys.transaction(async () => {
			await repo.lidMapping.storeLIDPNMappings([{ pn: '4499999999@s.whatsapp.net', lid: '5599999999@lid' }])
			await repo.migrateSession(pnOf(7), lidOf(7))
			await repo.lidMapping.storeLIDPNMappings([pairs[7]!])
		}, 'app')
		expect(saved).toEqual([['identity-key', 'session', 'lid-mapping']])
	})

	/** Contact 7 with sessions of two devices, and a device list that names both. */
	const addTwoDevices = async () => {
		const state = await load()
		await addSessions(state)
		const session = (await state.keys.get('session', ['4400000007.0']))['4400000007.0']!
		await state.keys.set({ session: { '4400000007.3': session }, 'device-list': { '4400000007': ['0', '3'] } })
	}

	const pnRows = ['4400000007.0', '4400000007.3']
	const lidRows = ['5500000007_1.0', '5500000007_1.3']

	it('moves the sessions of a contact whose device list can never be read', async () => {
		await addTwoDevices()
		const { repo } = await open(await load(), {
			get: (type, ids) => type === 'device-list' && ids.includes('4400000007')
		})
		const learn = () => repo.lidMapping.storeLIDPNMappings([pairs[7]!])
		let now = 0
		jest.spyOn(performance, 'now').mockImplementation(() => now)
		for (let i = 0; i < 2; i++) {
			for (let n = 0; n < 5; n++) await expect(learn()).rejects.toThrow('cannot read')
			now += 30_000
		}

		await learn()
		expect(await repo.lidMapping.getLIDForPN(pnOf(7))).toBe(lidOf(7))
		const { keys } = await load()
		expect(Object.keys(await keys.get('session', [...pnRows, ...lidRows])).sort()).toEqual(lidRows)
		// someone may still repair it
		expect(await keys.get('device-list', ['4400000007'])).toEqual({ '4400000007': ['0', '3'] })
	})

	it('saves no pair without its sessions while the store cannot read device lists', async () => {
		await addTwoDevices()
		const { repo } = await open(await load(), { get: type => type === 'device-list' })
		let now = 0
		jest.spyOn(performance, 'now').mockImplementation(() => now)
		for (let i = 0; i < 6; i++) {
			await expect(repo.lidMapping.storeLIDPNMappings([pairs[7]!])).rejects.toThrow('cannot read')
			now += 30_000
		}

		const { keys } = await load()
		expect(await keys.get('lid-mapping', ['4400000007'])).toEqual({})
		expect(Object.keys(await keys.get('session', [...pnRows, ...lidRows])).sort()).toEqual(pnRows)
	})

	it('moves no session for a pair that a newer one replaced meanwhile', async () => {
		await addSessions(await load())
		const more = Array.from({ length: 300 }, (_, i) => ({ pn: pnOf(1_000 + i), lid: lidOf(1_000 + i) }))
		let newer: Promise<void> | undefined
		// as another message would, not as a part of the transaction
		const outside = AsyncLocalStorage.snapshot()
		const { repo } = await open(await load(), {
			get: type => {
				// during the transaction of the first part, before its sessions are known
				if (type === 'session') {
					newer ??= outside(() => repo.lidMapping.storeLIDPNMappings([{ pn: pnOf(7), lid: '777@lid' }]))
				}

				return false
			}
		})
		await repo.lidMapping.storeLIDPNMappings([...pairs, ...more])
		await newer
		const state = await load()
		expect(await state.keys.get('lid-mapping', ['4400000007'])).toEqual({ '4400000007': '777' })
		expect(Object.keys(await state.keys.get('session', ['777_1.0', '5500000007_1.0']))).toEqual(['777_1.0'])
		expect(await found(state)).toBe(COUNT)
	}, 30_000)

	it('rejects when a save failed without giving a reason', async () => {
		await addSessions(await load())
		const state = await load()
		const set = state.keys.set.bind(state.keys)
		// eslint-disable-next-line prefer-promise-reject-errors
		state.keys.set = data => ('lid-mapping' in data ? Promise.reject() : set(data))
		const { repo } = await open(state)
		const saved = repo.lidMapping.storeLIDPNMappings(pairs).then(() => true)
		expect(await saved.catch(() => false)).toBe(false)
	})

	it('saves the pair of a large batch when a transaction with a newer one is rolled back', async () => {
		await addSessions(await load())
		const more = Array.from({ length: 700 }, (_, i) => ({ pn: pnOf(1_000 + i), lid: lidOf(1_000 + i) }))
		const { keys, repo } = await open(await load())
		// the pair is in the last part
		const saving = repo.lidMapping.storeLIDPNMappings([...more, ...pairs])
		const app = keys.transaction(async () => {
			await repo.lidMapping.storeLIDPNMappings([{ pn: pnOf(7), lid: '777@lid' }])
			throw new Error('rolled back')
		}, 'app')
		await expect(app).rejects.toThrow('rolled back')
		await saving
		const state = await load()
		expect(await state.keys.get('lid-mapping', ['4400000007'])).toEqual({ '4400000007': '5500000007' })
		expect(await found(state)).toBe(COUNT)
	}, 30_000)

	it.each([5, {}, '', null])('saves all pairs when a 6.x row has %j as the identity key', async remoteIdentityKey => {
		await addSessions(await load())
		const state = await load()
		const row = {
			version: 'v1',
			_sessions: {
				key: {
					registrationId: 1,
					currentRatchet: { rootKey: 'AA==' },
					indexInfo: { baseKey: 'key', baseKeyType: 1, closed: -1, used: 1, created: 1, remoteIdentityKey },
					_chains: {}
				}
			}
		}
		await state.keys.set({ session: { '4400000007.0': row as any } })
		const { repo } = await open(state)
		await repo.lidMapping.storeLIDPNMappings(pairs)
		expect(await repo.lidMapping.getLIDForPN(pnOf(7))).toBe(lidOf(7))
		expect(await found(await load())).toBeGreaterThanOrEqual(COUNT - 1)
	})

	it('does not read the store for each contact when it is down', async () => {
		const { repo, reads } = await open(await load(), { get: type => type !== 'lid-mapping' })
		const many = Array.from({ length: 5_000 }, (_, i) => ({ pn: pnOf(i), lid: lidOf(i) }))
		await expect(repo.lidMapping.storeLIDPNMappings(many)).rejects.toThrow('cannot read')
		expect(reads.length).toBeLessThan(100)
	})

	it('saves the other pairs when the sessions of several contacts cannot be read', async () => {
		await addSessions(await load())
		const damaged = [0, 1, 2, 30, 31, 59]
		const { repo } = await open(await load(), {
			get: (type, ids) => type === 'session' && damaged.some(i => ids.includes(`${4400000000 + i}.0`))
		})
		await expect(repo.lidMapping.storeLIDPNMappings(pairs)).rejects.toThrow('cannot read')
		const state = await load()
		const mapped = await state.keys.get(
			'lid-mapping',
			pairs.map(({ pn }) => pn.split('@')[0]!)
		)
		expect(Object.keys(mapped)).toHaveLength(COUNT - damaged.length)
	})

	it('reads the store three times for each part of 250 pairs', async () => {
		const { repo, reads } = await open(await load())
		const many = Array.from({ length: 5_000 }, (_, i) => ({ pn: pnOf(i), lid: lidOf(i) }))
		const count = kind === 'file' ? 200 : 5_000
		await repo.lidMapping.storeLIDPNMappings(many.slice(0, count))
		const parts = Array.from({ length: Math.ceil(count / 250) }, () => ['lid-mapping', 'device-list', 'session'])
		expect(reads).toEqual(parts.flat())
	})
})
