import { describe, expect, it } from '@jest/globals'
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
