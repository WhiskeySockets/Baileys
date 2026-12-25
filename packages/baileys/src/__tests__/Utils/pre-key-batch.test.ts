import { jest } from '@jest/globals'
import type { AuthenticationCreds, KeyPair, SignalDataSet, SignalKeyStore } from '../../Types'

const { addTransactionCapability, initAuthCreds } = await import('../../Utils/auth-utils')
const { Curve } = await import('../../Utils/crypto')
const { countMissingPreKeys, getPreKeysNodeWith, PRE_KEYS_PER_TURN, prepareKeyPairs } =
	await import('../../Utils/pre-key-batch')
const { getNextPreKeys, getNextPreKeysNode } = await import('../../Utils/signal')
const { getBinaryNodeChild, getBinaryNodeChildren } = await import('../../WABinary')
const { default: logger } = await import('../../Utils/logger')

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
const getNode = async (creds: AuthenticationCreds, keys: SignalKeyStore, count: number, pairs: KeyPair[]) => {
	const result = await getPreKeysNodeWith({ creds, keys }, count, pairs)
	if (!result) throw new Error('too few key pairs')
	return result
}

const makeNode = async (creds: AuthenticationCreds, keys: SignalKeyStore, count = BATCH) =>
	getNode(creds, keys, count, await prepareKeyPairs(countMissingPreKeys(creds, count), active))

const uploadedKeys = ({ node }: Awaited<ReturnType<typeof makeNode>>) =>
	getBinaryNodeChildren(getBinaryNodeChild(node, 'list'), 'key').map(key => ({
		id: String(Buffer.from(getBinaryNodeChild(key, 'id')!.content as Uint8Array).readUIntBE(0, 3)),
		value: Buffer.from(getBinaryNodeChild(key, 'value')!.content as Uint8Array)
	}))

describe('a large batch of pre-keys', () => {
	afterEach(() => {
		jest.restoreAllMocks()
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

	it('makes only the missing keys', async () => {
		const creds = initAuthCreds()
		const { keys } = makeStore()
		// saved, but the server never confirmed them
		Object.assign(creds, (await makeNode(creds, keys, 100)).allocUpdate)

		const pairs = await prepareKeyPairs(countMissingPreKeys(creds, BATCH), active)

		expect(pairs).toHaveLength(BATCH - 100)
		// the store of this test refuses to replace a key
		const uploaded = uploadedKeys(await getNode(creds, keys, BATCH, pairs))
		expect(uploaded.map(({ id }) => id)).toEqual(idsFrom(1, BATCH))
	})

	it('makes only a few keys in each pass of the event loop, however many accounts connect', async () => {
		const made = jest.spyOn(Curve, 'generateKeyPair')
		const perPass: number[] = []
		let done = false
		const all = Promise.all(Array.from({ length: 4 }, () => prepareKeyPairs(BATCH, active))).finally(
			() => (done = true)
		)
		while (!done) {
			await turn()
			perPass.push(made.mock.calls.length)
			made.mockClear()
		}

		await all
		expect(perPass.reduce((sum, count) => sum + count)).toBe(4 * BATCH)
		expect(Math.max(...perPass)).toBe(PRE_KEYS_PER_TURN)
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

	it.each([
		['a new account', {}],
		['an account with unsent keys, some of them missing', { nextPreKeyId: 101 }],
		['credentials older than the store', { nextPreKeyId: 51 }]
	])('reads the store no more often than without prepared keys: %s', async (_, changes) => {
		const creds = Object.assign(initAuthCreds(), changes)
		const reads = async (prepared: boolean) => {
			const { keys } = makeStore()
			// of the keys made earlier, half are used up
			for (let id = 1; id <= 100; id += 2) {
				if (creds.nextPreKeyId > 1) await keys.set({ 'pre-key': { [id]: Curve.generateKeyPair() } })
			}

			const get = jest.spyOn(keys, 'get')
			const store = addTransactionCapability(keys, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
			const pairs = prepared ? await prepareKeyPairs(BATCH, active) : []
			const { node } = await store.transaction(
				() => (prepared ? getNode(creds, store, BATCH, pairs) : getNextPreKeysNode({ creds, keys: store }, BATCH)),
				'test'
			)
			expect(getBinaryNodeChildren(getBinaryNodeChild(node, 'list'), 'key')).toHaveLength(BATCH)
			return get.mock.calls
		}

		expect(await reads(true)).toEqual(await reads(false))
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

		const uploaded = uploadedKeys(await getNode(creds, keys, BATCH, await batch))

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

	it('saves nothing if there are too few pairs for the IDs it can use', async () => {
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

		const made = jest.spyOn(Curve, 'generateKeyPair')
		expect(await getPreKeysNodeWith({ creds, keys }, BATCH, pairs)).toBeUndefined()
		expect(new Set(preKeys.keys())).toEqual(new Set([...idsFrom(1, 101), '900']))
		expect(made).not.toHaveBeenCalled()

		pairs.push(...(await prepareKeyPairs(BATCH - pairs.length, active)))
		const uploaded = uploadedKeys(await getNode(creds, keys, BATCH, pairs))
		expect(uploaded.map(({ id }) => id)).toEqual(idsFrom(901, BATCH))
		expect(new Set(preKeys.keys())).toEqual(new Set([...idsFrom(1, 101), '900', ...idsFrom(901, BATCH)]))
	})
})
