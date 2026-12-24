import { afterEach, expect, it, jest } from '@jest/globals'
import { createAddress, createSenderKeyDistribution, type SenderKeyStore } from '../src/index.js'

afterEach(() => {
	jest.restoreAllMocks()
})

// The first random bytes a process asks for are the only ones that can make the core panic, hence a file of its own.
it('reports what failed when the core panics, and works afterwards', async () => {
	const rows = new Map<string, Uint8Array>()
	const store: SenderKeyStore = {
		loadSenderKey: id => rows.get(id),
		commit: ({ senderKeys }) => {
			for (const [id, row] of Object.entries(senderKeys ?? {})) rows.set(id, row)
		}
	}
	const alice = createAddress('alice', 1)
	const mock = jest.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation(() => {
		throw new Error('no entropy')
	})
	await expect(createSenderKeyDistribution(store, '1@g.us', alice)).rejects.toThrow(/^the core failed: /)
	expect(rows.size).toBe(0)

	mock.mockRestore()
	await createSenderKeyDistribution(store, '1@g.us', alice)
	expect(rows.size).toBe(1)
})
