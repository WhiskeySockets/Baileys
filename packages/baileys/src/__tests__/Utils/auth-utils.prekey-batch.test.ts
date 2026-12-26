import { jest } from '@jest/globals'
import type { KeyPair } from '../../Types'
import { makeCacheableSignalKeyStore } from '../../Utils/auth-utils'

const pair = (byte: number): KeyPair => ({ public: Buffer.alloc(32, byte), private: Buffer.alloc(32, byte) })

const gate = () => {
	let release!: () => void
	const wait = new Promise<void>(resolve => (release = resolve))
	return { wait, release }
}

describe('pre-key cache batches', () => {
	it('waits for an earlier write before returning a cached key', async () => {
		const blocked = gate()
		const keys = makeCacheableSignalKeyStore({ get: async () => ({}), set: async () => blocked.wait })
		const write = keys.set({ 'pre-key': { '1': pair(1), '2': pair(2) } })
		const read = keys.get('pre-key', ['1', '2'])
		await new Promise(resolve => setImmediate(resolve))
		blocked.release()
		await write

		expect(await read).toEqual({ '1': pair(1), '2': pair(2) })
	})

	it('rechecks a write that began while the upload range was being read', async () => {
		const started = gate()
		const reading = gate()
		const writing = gate()
		const get = jest.fn(async () => {
			started.release()
			await reading.wait
			return {}
		})
		const keys = makeCacheableSignalKeyStore({ get, set: async () => writing.wait })

		const read = keys.get('pre-key', ['1', '2'])
		await started.wait
		const write = keys.set({ 'pre-key': { '2': pair(2) } })
		reading.release()
		await new Promise(resolve => setImmediate(resolve))
		writing.release()
		await write

		expect(await read).toEqual({ '2': pair(2) })
		expect(get).toHaveBeenCalledTimes(1)
		expect(await keys.get('pre-key', ['2'])).toEqual({ '2': pair(2) })
		expect(get).toHaveBeenCalledTimes(1)
	})

	it('awaits a custom cache before deciding which IDs to fetch', async () => {
		const get = jest.fn(async () => ({}))
		const keys = makeCacheableSignalKeyStore({ get, set: async () => {} }, undefined, {
			get: async <T>(id: string) => (id === 'pre-key.1' ? pair(1) : undefined) as T,
			set: () => {},
			del: () => {},
			flushAll: () => {}
		})

		expect(await keys.get('pre-key', ['1', '2'])).toEqual({ '1': pair(1) })
		expect(get).toHaveBeenCalledWith('pre-key', ['2'])
	})
})
