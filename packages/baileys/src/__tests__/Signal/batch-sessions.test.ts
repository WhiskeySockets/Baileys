import { afterEach, beforeEach, describe, expect, it } from '@jest/globals'
import { mkdtempSync, rmSync } from 'fs'
import { isSignalError } from 'libsignal'
import { tmpdir } from 'os'
import { join } from 'path'
import { makeLibSignalRepository, sessionsLookupOf } from '../../Signal/libsignal'
import type { SignalDataSet, SignalDataTypeMap, SignalKeyStore } from '../../Types'
import { addTransactionCapability, initAuthCreds, makeCacheableSignalKeyStore } from '../../Utils/auth-utils'
import { Curve, signedKeyPair } from '../../Utils/crypto'
import { generateRegistrationId } from '../../Utils/generics'
import logger from '../../Utils/logger'
import type { AuthStore } from '../../Utils/open-auth-store'
import { parseAndInjectE2ESessions } from '../../Utils/signal'
import { useSqliteAuthState } from '../../Utils/use-sqlite-auth-state'
import { ALL_DATABASES, type TestDatabase } from '../TestUtils/auth-database'
import { pair } from '../TestUtils/signal-side'

const makeCountingStore = () => {
	const data = new Map<string, Map<string, unknown>>()
	let getCalls = 0
	let setCalls = 0
	let failNextSet = false

	const store: SignalKeyStore = {
		lidLayout: { sessions: new Map(), senderKeys: new Set() },
		get: async (type, ids) => {
			getCalls++
			const bucket = data.get(type)
			const out: Record<string, any> = {}
			if (bucket) {
				for (const id of ids) {
					if (bucket.has(id)) out[id] = bucket.get(id)
				}
			}

			return out
		},
		set: async (changes: SignalDataSet) => {
			setCalls++
			if (failNextSet) {
				failNextSet = false
				throw new Error('store write failed')
			}

			for (const type in changes) {
				const bucket = changes[type as keyof SignalDataTypeMap]
				if (!bucket) continue
				let map = data.get(type)
				if (!map) data.set(type, (map = new Map()))
				for (const id in bucket) {
					const val = bucket[id]
					if (val === null || val === undefined) map.delete(id)
					else map.set(id, val)
				}
			}
		}
	}

	return {
		store,
		counts: () => ({ getCalls, setCalls }),
		resetCounts: () => {
			getCalls = 0
			setCalls = 0
		},
		setFailNext: () => {
			failNextSet = true
		}
	}
}

const makeBundle = (seed: number) => {
	const identity = Curve.generateKeyPair()
	const signedPreKey = signedKeyPair(identity, seed)
	const preKey = Curve.generateKeyPair()
	return {
		registrationId: generateRegistrationId(),
		identityKey: Buffer.concat([Buffer.from([0x05]), identity.public]),
		signedPreKey: {
			keyId: signedPreKey.keyId,
			publicKey: Buffer.concat([Buffer.from([0x05]), signedPreKey.keyPair.public]),
			signature: signedPreKey.signature
		},
		preKey: {
			keyId: seed + 1000,
			publicKey: Buffer.concat([Buffer.from([0x05]), preKey.public])
		}
	}
}

type Repository = ReturnType<typeof makeLibSignalRepository>
type Bundle = Parameters<Repository['injectE2ESession']>[0]

/** Sets up the sessions at the same time, as a send does. */
const injectAll = async (repo: Repository, bundles: Bundle[]) => {
	const results = await Promise.allSettled(bundles.map(bundle => repo.injectE2ESession(bundle)))
	const failed = results.find(result => result.status === 'rejected')
	if (failed && !isSignalError(failed.reason)) throw failed.reason
	return {
		succeeded: bundles.filter((_, i) => results[i]!.status === 'fulfilled').map(({ jid }) => jid),
		firstError: failed?.reason as unknown
	}
}

describe('sessions of many devices', () => {
	const makeRepo = () => {
		const backing = makeCountingStore()
		const creds = initAuthCreds()
		const cached = makeCacheableSignalKeyStore(backing.store, logger)
		const keys = addTransactionCapability(cached, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
		const repo = makeLibSignalRepository({ creds, keys }, logger, async () => undefined)
		return { repo, backing, keys }
	}

	it('finds 20 sessions with one read', async () => {
		const { repo, backing } = makeRepo()
		const jids = Array.from({ length: 20 }, (_, i) => `${90000000000 + i}@lid`)
		const bundles = jids.map((jid, i) => ({ jid, session: makeBundle(i + 1), onlyIfMissing: true }))

		const { succeeded, firstError } = await injectAll(repo, bundles)
		expect(firstError).toBeUndefined()
		expect(succeeded).toEqual(jids)

		// Fresh repo over the same backing store with an empty cache
		const creds2 = initAuthCreds()
		const keys2 = addTransactionCapability(makeCacheableSignalKeyStore(backing.store, logger), logger, {
			maxCommitRetries: 1,
			delayBetweenTriesMs: 1
		})
		const repo2 = makeLibSignalRepository({ creds: creds2, keys: keys2 }, logger, async () => undefined)
		backing.resetCounts()
		const missing = Array.from({ length: 5 }, (_, i) => `${91000000000 + i}@lid`)
		const valid = await sessionsLookupOf(repo2)!([...jids, ...missing])
		expect(backing.counts().getCalls).toBe(1)
		expect(valid.size).toBe(20)
		for (const jid of jids) expect(valid.has(jid)).toBe(true)
		for (const jid of missing) expect(valid.has(jid)).toBe(false)

		repo.close?.()
		repo2.close?.()
	})

	it('sets up the other sessions when the signature of one is wrong', async () => {
		const { repo } = makeRepo()
		const good1 = '90000000101@lid'
		const bad = '90000000102@lid'
		const good2 = '90000000103@lid'

		const badBundle = makeBundle(2)
		badBundle.signedPreKey.signature = Buffer.alloc(64, 0xff)

		const { succeeded, firstError } = await injectAll(repo, [
			{ jid: good1, session: makeBundle(1), onlyIfMissing: true },
			{ jid: bad, session: badBundle, onlyIfMissing: true },
			{ jid: good2, session: makeBundle(3), onlyIfMissing: true }
		])
		expect(firstError).toBeDefined()
		expect(succeeded).toEqual([good1, good2])
		expect((await repo.validateSession(good1)).exists).toBe(true)
		expect((await repo.validateSession(bad)).exists).toBe(false)
		expect((await repo.validateSession(good2)).exists).toBe(true)
		repo.close?.()
	})

	it('clears withoutKeys and rethrows when the store fails to commit', async () => {
		const { repo, backing } = makeRepo()
		const jids = ['90000000201@lid', '90000000202@lid']
		const bundles = jids.map((jid, i) => makeBundle(i + 10))
		const withoutKeys = new Set(jids)

		const node = {
			tag: 'iq',
			attrs: {},
			content: [
				{
					tag: 'list',
					attrs: {},
					content: jids.map((jid, i) => {
						const b = bundles[i]!
						const reg = Buffer.alloc(4)
						reg.writeUInt32BE(b.registrationId, 0)
						const skeyId = Buffer.alloc(3)
						skeyId.writeUIntBE(b.signedPreKey.keyId, 0, 3)
						const pkeyId = Buffer.alloc(3)
						pkeyId.writeUIntBE(b.preKey.keyId, 0, 3)
						return {
							tag: 'user',
							attrs: { jid },
							content: [
								{ tag: 'registration', attrs: {}, content: reg },
								{ tag: 'identity', attrs: {}, content: b.identityKey.subarray(1) },
								{
									tag: 'skey',
									attrs: {},
									content: [
										{ tag: 'id', attrs: {}, content: skeyId },
										{ tag: 'value', attrs: {}, content: b.signedPreKey.publicKey.subarray(1) },
										{ tag: 'signature', attrs: {}, content: b.signedPreKey.signature }
									]
								},
								{
									tag: 'key',
									attrs: {},
									content: [
										{ tag: 'id', attrs: {}, content: pkeyId },
										{ tag: 'value', attrs: {}, content: b.preKey.publicKey.subarray(1) }
									]
								}
							]
						}
					})
				}
			]
		}

		backing.setFailNext()
		await expect(parseAndInjectE2ESessions(node, repo, true, withoutKeys)).rejects.toThrow('store write failed')
		expect(withoutKeys.size).toBe(0)
		repo.close?.()
	})

	it('sets up every session when a save fails once', async () => {
		const backing = makeCountingStore()
		const creds = initAuthCreds()
		const keys = addTransactionCapability(makeCacheableSignalKeyStore(backing.store, logger), logger, {
			maxCommitRetries: 3,
			delayBetweenTriesMs: 1
		})
		const repo = makeLibSignalRepository({ creds, keys }, logger, async () => undefined)
		const jids = ['90000000301@lid', '90000000302@lid', '90000000303@lid']
		const bundles = jids.map((jid, i) => ({ jid, session: makeBundle(i + 20), onlyIfMissing: true }))

		backing.setFailNext()
		const { succeeded, firstError } = await injectAll(repo, bundles)
		expect(firstError).toBeUndefined()
		expect(succeeded).toEqual(jids)
		expect(succeeded).toHaveLength(3)
		expect((await sessionsLookupOf(repo)!(jids)).size).toBe(3)
		repo.close?.()
	})

	it('works with 7.3.0 useSqliteAuthState across reopen', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'baileys-batch-730-'))
		const dbPath = join(dir, 'auth.db')
		try {
			const driver = process.versions.bun ? 'bun:sqlite' : 'better-sqlite3'
			const auth1 = await useSqliteAuthState({ dbPath, driver })
			const keys1 = addTransactionCapability(makeCacheableSignalKeyStore(auth1.state.keys, logger), logger, {
				maxCommitRetries: 1,
				delayBetweenTriesMs: 1
			})
			const repo1 = makeLibSignalRepository({ creds: auth1.state.creds, keys: keys1 }, logger, async () => undefined)
			const jids = Array.from({ length: 10 }, (_, i) => `${90000000400 + i}@lid`)
			const { succeeded, firstError } = await injectAll(
				repo1,
				jids.map((jid, i) => ({ jid, session: makeBundle(i + 30), onlyIfMissing: true }))
			)
			expect(firstError).toBeUndefined()
			expect(succeeded).toEqual(jids)
			repo1.close?.()
			await auth1.close()

			const auth2 = await useSqliteAuthState({ dbPath, driver })
			const keys2 = addTransactionCapability(makeCacheableSignalKeyStore(auth2.state.keys, logger), logger, {
				maxCommitRetries: 1,
				delayBetweenTriesMs: 1
			})
			const repo2 = makeLibSignalRepository({ creds: auth2.state.creds, keys: keys2 }, logger, async () => undefined)
			for (const jid of jids) expect(await repo2.validateSession(jid)).toEqual({ exists: true })
			repo2.close?.()
			await auth2.close()
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})
})

describe.each(ALL_DATABASES)('sessions of many devices in %s', (_, makeDatabase) => {
	let db: TestDatabase
	let store: AuthStore

	beforeEach(async () => {
		db = await makeDatabase()
		store = await db.openStore()
	})

	afterEach(async () => {
		await store?.close()
		await db?.drop()
	})

	it('persists across reopen and rejects a taken-over handle without partial writes', async () => {
		const acc1 = await store.account('batch-acc')
		pair(acc1.state.creds, '15550001111:1@s.whatsapp.net', '90000001111:1@lid')
		await acc1.saveCreds()

		const keys1 = addTransactionCapability(makeCacheableSignalKeyStore(acc1.state.keys, logger), logger, {
			maxCommitRetries: 1,
			delayBetweenTriesMs: 1
		})
		const repo1 = makeLibSignalRepository({ creds: acc1.state.creds, keys: keys1 }, logger, async () => undefined)
		const firstBatch = Array.from({ length: 8 }, (_, i) => `${90000000500 + i}@lid`)
		const { succeeded } = await injectAll(
			repo1,
			firstBatch.map((jid, i) => ({ jid, session: makeBundle(i + 40), onlyIfMissing: true }))
		)
		expect(succeeded).toEqual(firstBatch)

		// Second handle takes over the account
		const acc2 = await store.account('batch-acc')
		const secondBatch = Array.from({ length: 5 }, (_, i) => `${90000000600 + i}@lid`)
		await expect(
			injectAll(
				repo1,
				secondBatch.map((jid, i) => ({ jid, session: makeBundle(i + 60), onlyIfMissing: true }))
			)
		).rejects.toMatchObject({ message: expect.any(String) })

		// Second handle sees firstBatch, and NONE of secondBatch
		const keys2 = addTransactionCapability(makeCacheableSignalKeyStore(acc2.state.keys, logger), logger, {
			maxCommitRetries: 1,
			delayBetweenTriesMs: 1
		})
		const repo2 = makeLibSignalRepository({ creds: acc2.state.creds, keys: keys2 }, logger, async () => undefined)
		const valid = await sessionsLookupOf(repo2)!([...firstBatch, ...secondBatch])
		expect(valid.size).toBe(firstBatch.length)
		for (const jid of firstBatch) expect(valid.has(jid)).toBe(true)
		for (const jid of secondBatch) expect(valid.has(jid)).toBe(false)

		repo1.close?.()
		repo2.close?.()
		await acc2.close()
	})
})
