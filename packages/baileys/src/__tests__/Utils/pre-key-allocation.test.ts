import { jest } from '@jest/globals'
import type { SignalDataSet, SignalKeyStore } from '../../Types'
import { addTransactionCapability, initAuthCreds } from '../../Utils/auth-utils'
import logger from '../../Utils/logger'
import { preKeyAllocation } from '../../Utils/pre-key-manager'

const setup = (get: SignalKeyStore['get'] = async () => ({}), maxCommitRetries = 2) => {
	const set = jest.fn<(data: SignalDataSet) => Promise<void>>().mockResolvedValue(undefined)
	set.mockRejectedValueOnce(new Error('busy'))
	const store = addTransactionCapability({ get, set }, logger, {
		maxCommitRetries,
		delayBetweenTriesMs: 1
	})
	return { store, set }
}

describe('retrying a pre-key save', () => {
	it('keeps trying while the allocation is current', async () => {
		const { store, set } = setup()
		const check = jest.fn<() => void>()
		const data = { 'pre-key': { '1': initAuthCreds().noiseKey } }
		await store.transaction(
			preKeyAllocation(check, async () => store.set(data)),
			'me'
		)
		expect(set).toHaveBeenCalledTimes(2)
		expect(set).toHaveBeenLastCalledWith(data)
	})

	it('checks again if the socket closes while the retry is reading', async () => {
		let current = true
		const { store, set } = setup(async () => {
			current = false
			return {}
		})
		const check = () => {
			if (!current) throw new Error('ended')
		}

		const allocate = preKeyAllocation(check, async () => store.set({ 'pre-key': { '1': initAuthCreds().noiseKey } }))
		await expect(store.transaction(allocate, 'me')).rejects.toThrow('ended')
		expect(set).toHaveBeenCalledTimes(1)
	})

	it('waits for the store to recover if both the first write and the next read fail', async () => {
		let reads = 0
		const { store, set } = setup(async () => {
			if (++reads === 1) throw new Error('still busy')
			return {}
		}, 3)
		const allocate = preKeyAllocation(
			() => {},
			async () => store.set({ 'pre-key': { '1': initAuthCreds().noiseKey } })
		)
		await store.transaction(allocate, 'me')
		expect(reads).toBe(2)
		expect(set).toHaveBeenCalledTimes(2)
	})

	it('does not report a successful allocation without writing when retries are disabled', async () => {
		const { store, set } = setup(undefined, 0)
		const allocate = preKeyAllocation(
			() => {},
			async () => store.set({ 'pre-key': { '1': initAuthCreds().noiseKey } })
		)
		await expect(store.transaction(allocate, 'me')).rejects.toThrow('busy')
		expect(set).toHaveBeenCalledTimes(1)
	})

	it.each(['session', 'sender-key'] as const)('never discards a %s write with a pre-key', async type => {
		const { store, set } = setup()
		const check = jest.fn(() => {
			throw new Error('old connection')
		})
		const data: SignalDataSet = { 'pre-key': { '1': initAuthCreds().noiseKey }, [type]: { alice: new Uint8Array([1]) } }
		await store.transaction(
			preKeyAllocation(check, async () => store.set(data)),
			'me'
		)
		expect(check).not.toHaveBeenCalled()
		expect(set).toHaveBeenCalledTimes(2)
		expect(set).toHaveBeenLastCalledWith(data)
	})
})
