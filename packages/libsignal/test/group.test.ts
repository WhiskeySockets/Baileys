import { describe, expect, it, jest } from '@jest/globals'
import { GroupCipher, ProtocolAddress, SenderKeyName } from 'baileys-core'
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

describe('senderKeyId', () => {
	const outcome = (work: () => string) => {
		try {
			return work()
		} catch (error) {
			return { error }
		}
	}

	it.each<[string, unknown, unknown]>([
		[group, 'alice', 1],
		[group, '', 0],
		['', 'a::b_1é', 0xffff_ffff],
		[group, 'alice', 2 ** 32],
		[group, 'alice', -1],
		[group, 'alice', 1.9],
		[group, 'alice', NaN],
		[group, 'alice', '1'],
		[group, 'a.b', 1],
		[group, undefined, 1],
		[group, '😀\ud800', 1],
		['\udc00@g.us', 'alice', 1]
	])('is the id the core uses: %j %j %j', (groupId, name, deviceId) => {
		const ours = outcome(() => senderKeyId(groupId as string, { name, deviceId } as typeof aliceAddress))
		const core = outcome(() =>
			new SenderKeyName(groupId as string, new ProtocolAddress(name as string, deviceId as number)).toString()
		)
		expect(ours).toEqual(core)
	})
})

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

	it.each(['legacy', 'native'] as const)('reads once per locked %s send and observes the next writer', async format => {
		const alice = new Party('alice')
		const bob = new Party('bob')
		const other = new Party('alice')
		const options = { senderKeyFormat: format }
		const id = senderKeyId(group, aliceAddress)
		const store = alice.store()
		let reads = 0
		store.loadSenderKey = async key => {
			reads++
			expect(key).toBe(id)
			return alice.senderKeys.get(key)
		}

		for (const value of ['new', 'existing', 'replaced']) {
			if (value === 'replaced') {
				await createSenderKeyDistribution(other.store(), group, aliceAddress, options)
				alice.senderKeys.set(id, other.senderKeys.get(id)!)
			}

			const sent = await groupEncrypt(store, group, aliceAddress, text(value), options)
			await processSenderKeyDistribution(bob.store(), group, aliceAddress, sent.senderKeyDistributionMessage, options)
			expect(read(await groupDecrypt(bob.store(), group, aliceAddress, sent.ciphertext, options))).toBe(value)
			expect(reads).toBe(alice.commits.length)
		}

		expect(reads).toBe(3)
	})

	it('reads the row again between distribution and encryption without a store lock', async () => {
		const alice = new Party('alice')
		const store = alice.store()
		await createSenderKeyDistribution(store, group, aliceAddress)
		delete store.transaction
		let reads = 0
		store.loadSenderKey = key => {
			reads++
			return alice.senderKeys.get(key)
		}

		await groupEncrypt(store, group, aliceAddress, text('one'))
		expect(reads).toBe(2)
	})

	it('observes a replacement when a transaction becomes available after the first read', async () => {
		const alice = new Party('alice')
		const other = new Party('alice')
		const bob = new Party('bob')
		const store = alice.store()
		await createSenderKeyDistribution(store, group, aliceAddress)
		const replacement = await createSenderKeyDistribution(other.store(), group, aliceAddress)
		await processSenderKeyDistribution(bob.store(), group, aliceAddress, replacement)

		const transaction = store.transaction
		delete store.transaction
		store.loadSenderKey = key => {
			const row = alice.senderKeys.get(key)
			alice.senderKeys.set(key, other.senderKeys.get(key)!)
			store.transaction = transaction
			return row
		}

		const sent = await groupEncrypt(store, group, aliceAddress, text('one'))
		expect(read(await groupDecrypt(bob.store(), group, aliceAddress, sent.ciphertext))).toBe('one')
	})

	it('drops the pending group write if the save fails', async () => {
		const alice = new Party('alice')
		const bob = new Party('bob')
		const store = alice.store()
		const distribution = await createSenderKeyDistribution(store, group, aliceAddress)
		await processSenderKeyDistribution(bob.store(), group, aliceAddress, distribution)
		const before = alice.senderKeys.get(senderKeyId(group, aliceAddress))!.slice()
		const failing = {
			...store,
			commit: async () => {
				throw new Error('disk full')
			}
		}
		await expect(groupEncrypt(failing, group, aliceAddress, text('lost'))).rejects.toThrow('disk full')
		expect(alice.senderKeys.get(senderKeyId(group, aliceAddress))).toEqual(before)
		const sent = await groupEncrypt(store, group, aliceAddress, text('retry'))
		expect(read(await groupDecrypt(bob.store(), group, aliceAddress, sent.ciphertext))).toBe('retry')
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

	it.each(['legacy', 'native'] as const)('reports a missing %s sender key only on creation', async senderKeyFormat => {
		const alice = new Party('alice')
		const created = jest.fn<() => void>()
		const replaced = jest.fn<() => void>()
		const send = () =>
			groupEncrypt(alice.store(), group, aliceAddress, text('message'), {
				senderKeyFormat,
				onSenderKeyCreated: created,
				onSenderKeyReplaced: replaced
			})
		await send()
		await send()
		expect(created).toHaveBeenCalledTimes(1)
		alice.senderKeys.delete(senderKeyId(group, aliceAddress))
		await send()
		expect(created).toHaveBeenCalledTimes(2)
		expect(replaced).not.toHaveBeenCalled()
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
