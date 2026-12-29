import { describe, expect, it, jest } from '@jest/globals'
import { GroupCipher } from 'baileys-core'
import {
	createAddress,
	createSenderKeyDistribution,
	groupDecrypt,
	groupEncrypt,
	processSenderKeyDistribution,
	senderKeyId
} from '../src/index.js'
import { Party, read, text } from './helpers.js'

const group = '123-456@g.us'
const aliceAddress = createAddress('alice', 1)

describe('sender keys', () => {
	it('distributes, encrypts and decrypts', async () => {
		const alice = new Party('alice')
		const bob = new Party('bob')

		const first = await groupEncrypt(alice.store(), group, aliceAddress, text('hello group'))
		await processSenderKeyDistribution(bob.store(), group, aliceAddress, first.senderKeyDistributionMessage)
		expect(read(await groupDecrypt(bob.store(), group, aliceAddress, first.ciphertext))).toBe('hello group')

		const second = await groupEncrypt(alice.store(), group, aliceAddress, text('again'))
		expect(read(await groupDecrypt(bob.store(), group, aliceAddress, second.ciphertext))).toBe('again')
	})

	it('stores the record under senderKeyId, as 6.x-readable JSON by default', async () => {
		const alice = new Party('alice')
		alice.locks = []
		await createSenderKeyDistribution(alice.store(), group, aliceAddress)
		const id = senderKeyId(group, aliceAddress)
		expect(alice.locks).toEqual([[{ type: 'sender-key', id }]])
		const row = alice.senderKeys.get(id)
		expect(row).toBeInstanceOf(Uint8Array)
		expect(() => JSON.parse(Buffer.from(row!).toString())).not.toThrow()
		expect(alice.commits).toHaveLength(1)
	})

	it('keeps the sender key stable across distributions', async () => {
		const alice = new Party('alice')
		const bob = new Party('bob')
		const distribution = await createSenderKeyDistribution(alice.store(), group, aliceAddress)
		await processSenderKeyDistribution(bob.store(), group, aliceAddress, distribution)
		const { ciphertext } = await groupEncrypt(alice.store(), group, aliceAddress, text('same key'))
		expect(read(await groupDecrypt(bob.store(), group, aliceAddress, ciphertext))).toBe('same key')
	})

	it.each(['legacy', 'native'] as const)(
		'replaces unreadable %s records only from a distribution',
		async senderKeyFormat => {
			const alice = new Party('alice')
			const bob = new Party('bob')
			const id = senderKeyId(group, aliceAddress)
			const damaged = senderKeyFormat === 'legacy' ? text('[{') : new Uint8Array([255])
			alice.senderKeys.set(id, damaged)
			bob.senderKeys.set(id, damaged)
			let replacements = 0
			const options = {
				senderKeyFormat,
				onSenderKeyReplaced: () => void replacements++
			}
			const first = await groupEncrypt(alice.store(), group, aliceAddress, text('one'), options)
			await expect(groupDecrypt(bob.store(), group, aliceAddress, first.ciphertext, options)).rejects.toThrow()
			await expect(
				processSenderKeyDistribution(bob.store(), group, aliceAddress, text('bad'), options)
			).rejects.toThrow()
			expect(bob.senderKeys.get(id)).toBe(damaged)
			await processSenderKeyDistribution(bob.store(), group, aliceAddress, first.senderKeyDistributionMessage, options)
			expect(read(await groupDecrypt(bob.store(), group, aliceAddress, first.ciphertext, options))).toBe('one')
			const second = await groupEncrypt(alice.store(), group, aliceAddress, text('two'), options)
			expect(read(await groupDecrypt(bob.store(), group, aliceAddress, second.ciphertext, options))).toBe('two')
			expect(replacements).toBe(1)
		}
	)

	it('keeps a readable key after an unrelated encryption error', async () => {
		const alice = new Party('alice')
		const bob = new Party('bob')
		const first = await groupEncrypt(alice.store(), group, aliceAddress, text('one'))
		await processSenderKeyDistribution(bob.store(), group, aliceAddress, first.senderKeyDistributionMessage)
		const id = senderKeyId(group, aliceAddress)
		const row = alice.senderKeys.get(id)
		const cipher = jest.spyOn(GroupCipher.prototype, 'encrypt').mockRejectedValueOnce(new Error('cipher failed'))
		try {
			await expect(groupEncrypt(alice.store(), group, aliceAddress, text('two'))).rejects.toThrow('cipher failed')
			expect(alice.senderKeys.get(id)).toBe(row)
			expect(alice.commits).toHaveLength(1)
		} finally {
			cipher.mockRestore()
		}

		const second = await groupEncrypt(alice.store(), group, aliceAddress, text('two'))
		expect(read(await groupDecrypt(bob.store(), group, aliceAddress, second.ciphertext))).toBe('two')
		expect(read(await groupDecrypt(bob.store(), group, aliceAddress, first.ciphertext))).toBe('one')
	})

	it('propagates a failed store read even if its message matches the core', async () => {
		const alice = new Party('alice')
		const store = alice.store()
		store.loadSenderKey = () => Promise.reject(new Error('invalid state in load_sender_key'))
		await expect(groupEncrypt(store, group, aliceAddress, text('one'))).rejects.toThrow('load_sender_key')
		expect(alice.commits).toHaveLength(0)
	})

	it('reports a missing sender key as NO_SESSION and writes nothing', async () => {
		const alice = new Party('alice')
		const bob = new Party('bob')
		const { ciphertext } = await groupEncrypt(alice.store(), group, aliceAddress, text('who are you'))
		await expect(groupDecrypt(bob.store(), group, aliceAddress, ciphertext)).rejects.toMatchObject({
			code: 'NO_SESSION'
		})
		expect(bob.commits).toHaveLength(0)
	})

	it('reports a replayed group message as DUPLICATE_MESSAGE', async () => {
		const alice = new Party('alice')
		const bob = new Party('bob')
		const { ciphertext, senderKeyDistributionMessage } = await groupEncrypt(
			alice.store(),
			group,
			aliceAddress,
			text('once')
		)
		await processSenderKeyDistribution(bob.store(), group, aliceAddress, senderKeyDistributionMessage)
		await groupDecrypt(bob.store(), group, aliceAddress, ciphertext)
		await expect(groupDecrypt(bob.store(), group, aliceAddress, ciphertext)).rejects.toMatchObject({
			code: 'DUPLICATE_MESSAGE'
		})
	})
})
