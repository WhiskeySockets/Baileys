import { jest } from '@jest/globals'
import type { AuthenticationCreds, KeyPair, SignalDataSet, SignalKeyStore } from '../../Types'

const crypto = await import('crypto')
// taken out before the mock: Bun also puts the mock into a module that is imported already
const originalGenerateKeyPair = crypto.generateKeyPair as (...args: unknown[]) => void
let jobsRunning = 0
let mostJobsRunning = 0
let failJobs = false
jest.unstable_mockModule('crypto', () => ({
	...crypto,
	generateKeyPair: (type: 'x25519', options: object, done: (...result: unknown[]) => void) => {
		if (failJobs) {
			setImmediate(() => done(new Error('unsupported')))
			return
		}

		mostJobsRunning = Math.max(mostJobsRunning, ++jobsRunning)
		originalGenerateKeyPair(type, options, (...result: unknown[]) => {
			jobsRunning--
			done(...result)
		})
	}
}))

const { initAuthCreds } = await import('../../Utils/auth-utils')
const { Curve } = await import('../../Utils/crypto')
const { countMissingPreKeys, getPreKeysNodeWith, PRE_KEY_JOBS, prepareKeyPairs } =
	await import('../../Utils/pre-key-batch')
const { getNextPreKeys } = await import('../../Utils/signal')
const { getBinaryNodeChild, getBinaryNodeChildren } = await import('../../WABinary')

const BATCH = 812

const makeStore = () => {
	const preKeys = new Map<string, KeyPair>()
	const keys = {
		get: async (_type: string, ids: string[]) =>
			Object.fromEntries(ids.flatMap(id => (preKeys.has(id) ? [[id, preKeys.get(id)]] : []))),
		set: async (data: SignalDataSet) => {
			for (const [id, key] of Object.entries(data['pre-key'] ?? {})) {
				if (preKeys.has(id)) throw new Error(`pre-key ${id} was replaced`)
				preKeys.set(id, key!)
			}
		}
	} as unknown as SignalKeyStore
	return { keys, preKeys }
}

const active = () => {}

const turn = () => new Promise(resolve => setImmediate(resolve))
const idsFrom = (first: number, count: number) => Array.from({ length: count }, (_, i) => String(first + i))
const makeNode = async (creds: AuthenticationCreds, keys: SignalKeyStore, count = BATCH) =>
	getPreKeysNodeWith({ creds, keys }, count, await prepareKeyPairs(countMissingPreKeys(creds, count), active))

const uploadedKeys = ({ node }: Awaited<ReturnType<typeof makeNode>>) =>
	getBinaryNodeChildren(getBinaryNodeChild(node, 'list'), 'key').map(key => ({
		id: String(Buffer.from(getBinaryNodeChild(key, 'id')!.content as Uint8Array).readUIntBE(0, 3)),
		value: Buffer.from(getBinaryNodeChild(key, 'value')!.content as Uint8Array)
	}))

describe('a large batch of pre-keys', () => {
	beforeEach(() => {
		failJobs = false
		mostJobsRunning = 0
	})

	it.each([5, BATCH])('uploads %i different saved keys with IDs in a row', async count => {
		const creds = Object.assign(initAuthCreds(), { nextPreKeyId: 41, firstUnuploadedPreKeyId: 41 })
		const { keys, preKeys } = makeStore()

		const result = await makeNode(creds, keys, count)

		const uploaded = uploadedKeys(result)
		expect(uploaded.map(({ id }) => id)).toEqual(idsFrom(41, count))
		expect([...preKeys.keys()]).toEqual(idsFrom(41, count))
		expect(uploaded.every(({ id, value }) => value.equals(preKeys.get(id)!.public))).toBe(true)
		expect(new Set(uploaded.map(({ value }) => value.toString('hex'))).size).toBe(count)
		expect(result.allocUpdate).toEqual({ nextPreKeyId: 41 + count })
		expect(result.commitUpdate).toEqual({ firstUnuploadedPreKeyId: 41 + count })
		expect(creds).toMatchObject({ nextPreKeyId: 41, firstUnuploadedPreKeyId: 41 })
	})

	it('has public keys that belong to their private keys', async () => {
		const other = Curve.generateKeyPair()

		const pairs = await prepareKeyPairs(BATCH, active)

		expect(pairs).toHaveLength(BATCH)
		for (const pair of pairs) {
			expect(pair.public).toHaveLength(32)
			expect(pair.private).toHaveLength(32)
			// the same form as the keys of the core
			expect(pair.private[0]! & 7).toBe(0)
			expect(pair.private[31]! & 192).toBe(64)
			const ours = Curve.sharedKey(pair.private, other.public)
			expect(Buffer.from(ours).equals(Curve.sharedKey(other.private, pair.public))).toBe(true)
		}
	})

	it('makes only the missing keys', async () => {
		const creds = initAuthCreds()
		const { keys } = makeStore()
		// saved, but the server never confirmed them
		Object.assign(creds, (await makeNode(creds, keys, 100)).allocUpdate)

		const pairs = await prepareKeyPairs(countMissingPreKeys(creds, BATCH), active)

		expect(pairs).toHaveLength(BATCH - 100)
		// the store of this test refuses to replace a key
		const uploaded = uploadedKeys(await getPreKeysNodeWith({ creds, keys }, BATCH, pairs))
		expect(uploaded.map(({ id }) => id)).toEqual(idsFrom(1, BATCH))
	})

	it('leaves threads for other work, however many accounts connect', async () => {
		let turns = 0
		let done = false
		const all = Promise.all(Array.from({ length: 4 }, () => prepareKeyPairs(BATCH, active)))
		void all.then(() => (done = true))
		while (!done) {
			await turn()
			turns++
		}

		await all
		expect(mostJobsRunning).toBe(PRE_KEY_JOBS)
		// and the event loop has gone on after each group of keys
		expect(turns).toBeGreaterThan((3 * BATCH) / PRE_KEY_JOBS)
	})

	it('serves the accounts in the order in which they asked', async () => {
		const order: number[] = []
		await Promise.all(
			Array.from({ length: 4 }, async (_, i) => {
				await prepareKeyPairs(BATCH, active)
				order.push(i)
			})
		)

		expect(order).toEqual([0, 1, 2, 3])
	})

	it('goes on with the next account when one stops', async () => {
		let stopped = false
		const first = prepareKeyPairs(BATCH, () => {
			if (stopped) throw new Error('connection ended')
		}).catch((err: Error) => err.message)
		const second = prepareKeyPairs(BATCH, active)
		await turn()
		stopped = true

		expect(await first).toBe('connection ended')
		expect(await second).toHaveLength(BATCH)
	})

	it('makes the keys in the core if the thread pool cannot', async () => {
		failJobs = true
		const { keys } = makeStore()

		const uploaded = uploadedKeys(await makeNode(initAuthCreds(), keys))

		expect(uploaded.map(({ id }) => id)).toEqual(idsFrom(1, BATCH))
	})

	it('goes on with the next account when the keys cannot be saved', async () => {
		const creds = initAuthCreds()
		const { keys } = makeStore()
		const broken: SignalKeyStore = {
			...keys,
			set: async () => {
				throw new Error('disk full')
			}
		}

		const failed = makeNode(creds, broken).catch((err: Error) => err.message)
		const next = makeNode(initAuthCreds(), keys)

		expect(await failed).toBe('disk full')
		expect(creds).toMatchObject({ nextPreKeyId: 1, firstUnuploadedPreKeyId: 1 })
		expect(uploadedKeys(await next)).toHaveLength(BATCH)
	})

	it('still uploads the full batch once if others keep taking IDs', async () => {
		const creds = initAuthCreds()
		const { keys, preKeys } = makeStore()
		let done = false
		const batch = prepareKeyPairs(BATCH, active).finally(() => (done = true))
		let taken = 0
		while (!done) {
			// what a retry receipt does
			Object.assign(creds, (await getNextPreKeys({ creds, keys }, 1)).update)
			taken++
			await turn()
		}

		const uploaded = uploadedKeys(await getPreKeysNodeWith({ creds, keys }, BATCH, await batch))

		expect(taken).toBeGreaterThan(1)
		expect(uploaded.map(({ id }) => id)).toEqual(idsFrom(taken + 1, BATCH))
		expect(preKeys.size).toBe(taken + BATCH)
	})

	it('leaves the keys alone that another process with the same store has saved', async () => {
		const { keys, preKeys } = makeStore()
		const { allocUpdate } = await makeNode(initAuthCreds(), keys, 50)
		const before = new Map(preKeys)

		// credentials from before those keys were made. The store of this test refuses to replace a key
		const result = await makeNode(initAuthCreds(), keys)

		expect(uploadedKeys(result).map(({ id }) => id)).toEqual(idsFrom(allocUpdate.nextPreKeyId!, BATCH))
		for (const [id, key] of before) expect(preKeys.get(id)).toBe(key)
	})

	it('saves nothing under IDs it then skips', async () => {
		const creds = initAuthCreds()
		const { keys, preKeys } = makeStore()
		// 100 saved keys the server never confirmed, so only the rest is made
		Object.assign(creds, (await makeNode(creds, keys, 100)).allocUpdate)
		const pairs = await prepareKeyPairs(countMissingPreKeys(creds, BATCH), active)
		// a retry receipt takes ID 101 and leaves those 100 behind, so there are fewer pairs than missing keys now
		const beforeReceipt = { ...creds, firstUnuploadedPreKeyId: creds.nextPreKeyId }
		Object.assign(creds, (await getNextPreKeys({ creds: beforeReceipt, keys }, 1)).update)
		// another process has saved a key that no pair is meant for
		await keys.set({ 'pre-key': { 900: Curve.generateKeyPair() } })

		const uploaded = uploadedKeys(await getPreKeysNodeWith({ creds, keys }, BATCH, pairs))

		expect(uploaded.map(({ id }) => id)).toEqual(idsFrom(901, BATCH))
		expect(new Set(preKeys.keys())).toEqual(new Set([...idsFrom(1, 101), '900', ...idsFrom(901, BATCH)]))
	})
})
