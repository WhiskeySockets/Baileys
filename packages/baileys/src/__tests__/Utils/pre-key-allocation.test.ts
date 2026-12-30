import { jest } from '@jest/globals'
import type { SignalDataSet, SignalKeyStore } from '../../Types'
import { addTransactionCapability } from '../../Utils/auth-utils'
import { Curve } from '../../Utils/crypto'
import logger from '../../Utils/logger'
import { preKeyAllocation, type PreKeyAllocationHooks } from '../../Utils/pre-key-manager'

const key = Curve.generateKeyPair()
const data: SignalDataSet = { 'pre-key': { '1': key } }

/** The first save fails. `allocate` saves `data` as new pre-keys. */
const setup = (get: SignalKeyStore['get'] = async () => ({}), maxCommitRetries = 3) => {
	const set = jest.fn<(data: SignalDataSet) => Promise<void>>().mockResolvedValue(undefined)
	set.mockRejectedValueOnce(new Error('busy'))
	const store = addTransactionCapability({ get, set }, logger, { maxCommitRetries, delayBetweenTriesMs: 1 })
	const allocate = (hooks: Partial<PreKeyAllocationHooks> = {}, saved = data) =>
		store.transaction(
			preKeyAllocation({ assertNeeded: () => {}, ...hooks }, async () => store.set(saved)),
			'me'
		)
	return { store, set, allocate }
}

/** a store with a pre-key at the ID, as `read` gives it */
const storeWith = (read: unknown) => (async () => ({ '1': read })) as unknown as SignalKeyStore['get']

describe('saving new pre-keys', () => {
	it('tries again while the keys are needed', async () => {
		const { set, allocate } = setup()
		await allocate()
		expect(set).toHaveBeenCalledTimes(2)
		expect(set).toHaveBeenLastCalledWith(data)
	})

	it('does not start when the connection has ended', async () => {
		const { set, allocate } = setup()
		const assertNeeded = () => {
			throw new Error('ended')
		}

		await expect(allocate({ assertNeeded })).rejects.toThrow('ended')
		expect(set).not.toHaveBeenCalled()
	})

	it('stops when the connection ends while the retry reads the store', async () => {
		let isEnded = false
		const { set, allocate } = setup(async () => {
			isEnded = true
			return {}
		})
		const assertNeeded = () => {
			if (isEnded) throw new Error('ended')
		}

		await expect(allocate({ assertNeeded })).rejects.toThrow('ended')
		expect(set).toHaveBeenCalledTimes(1)
	})

	it('waits for the store when the read before a retry fails too', async () => {
		let reads = 0
		const { set, allocate } = setup(async () => {
			if (++reads === 1) throw new Error('still busy')
			return {}
		})
		await allocate()
		expect(reads).toBe(2)
		expect(set).toHaveBeenCalledTimes(2)
	})

	it('leaves the key of another socket, and says so once', async () => {
		const { set, allocate } = setup(storeWith(Curve.generateKeyPair()))
		const onTaken = jest.fn()
		await expect(allocate({ onTaken })).rejects.toMatchObject({ output: { statusCode: 409 } })
		expect(onTaken).toHaveBeenCalledTimes(1)
		expect(set).toHaveBeenCalledTimes(1)
	})

	it.each([
		['bytes', key],
		['parsed JSON', JSON.parse(JSON.stringify(key))]
	])('knows its own key after a save that failed late, from a store that gives %s', async (_, read) => {
		const { set, allocate } = setup(storeWith(read))
		await allocate()
		expect(set).toHaveBeenCalledTimes(2)
	})

	it.each(['session', 'sender-key', 'identity-key'] as const)('never gives up a %s in the same save', async type => {
		const get = jest.fn(storeWith(Curve.generateKeyPair()))
		const { set, allocate } = setup(get as SignalKeyStore['get'])
		const assertNeeded = jest.fn(() => {
			throw new Error('ended')
		})
		const mixed: SignalDataSet = { ...data, [type]: { alice: new Uint8Array([1]) } }
		await allocate({ assertNeeded }, mixed)
		expect(assertNeeded).not.toHaveBeenCalled()
		expect(get).not.toHaveBeenCalled()
		expect(set).toHaveBeenCalledTimes(2)
		expect(set).toHaveBeenLastCalledWith(mixed)
	})

	it('removes a used pre-key without a check, also when that takes a second try', async () => {
		const get = jest.fn(storeWith(key))
		const { store, set } = setup(get as SignalKeyStore['get'])
		await store.transactWith({ records: [{ type: 'session', id: 'alice' }] }, async () => {
			await store.get('pre-key', ['1'])
			await store.set({ session: { alice: new Uint8Array([1]) }, 'pre-key': { '1': null } })
		})
		expect(get).toHaveBeenCalledTimes(1)
		expect(set).toHaveBeenCalledTimes(2)
		expect(set).toHaveBeenLastCalledWith({ session: { alice: new Uint8Array([1]) }, 'pre-key': { '1': null } })
	})
})
