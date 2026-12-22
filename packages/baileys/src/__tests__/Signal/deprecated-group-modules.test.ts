import { describe, expect, it, jest } from '@jest/globals'
import P from 'pino'
import {
	GroupCipher,
	GroupSessionBuilder,
	SenderKeyDistributionMessage,
	SenderKeyName,
	SenderKeyRecord
} from '../../Signal/Group'
import { deriveSecrets } from '../../Signal/Group/legacy-crypto'
import { makeLibSignalRepository } from '../../Signal/libsignal'
import type { SignalAuthState, SignalDataSet, SignalDataTypeMap, SignalKeyStore } from '../../Types'
import { addTransactionCapability, initAuthCreds } from '../../Utils/auth-utils'

/**
 * `lib/Signal/Group` shipped in 7.0.2 and can be deep-imported, so 7.1.0 keeps
 * it (deprecated) after group encryption moved into the core. These tests pin
 * that the kept modules still speak the same wire format as the core.
 */
const logger = P({ level: 'silent' })

const makeRepository = () => {
	const data: { [type: string]: { [id: string]: unknown } } = {}
	const store: SignalKeyStore = {
		get: async (type, ids) => {
			const out: { [id: string]: SignalDataTypeMap[typeof type] } = {}
			for (const id of ids) {
				const value = data[type]?.[id]
				if (value !== undefined && value !== null) out[id] = value as never
			}

			return out
		},
		set: async (update: SignalDataSet) => {
			for (const type of Object.keys(update)) {
				data[type] ||= {}
				for (const [id, value] of Object.entries(update[type as keyof SignalDataSet]!)) {
					if (value === null) delete data[type]![id]
					else data[type]![id] = value
				}
			}
		}
	}
	const auth: SignalAuthState = {
		creds: initAuthCreds(),
		keys: addTransactionCapability(store, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
	}
	return makeLibSignalRepository(auth, logger)
}

const makeLegacyStore = () => {
	const records = new Map<string, SenderKeyRecord>()
	return {
		loadSenderKey: async (name: SenderKeyName) => records.get(name.toString()) ?? new SenderKeyRecord(),
		storeSenderKey: async (name: SenderKeyName, record: SenderKeyRecord) => {
			records.set(name.toString(), record)
		}
	}
}

const group = '120363000000000001@g.us'
const alice = { jid: '5511900000001@s.whatsapp.net', sender: { id: '5511900000001', deviceId: 0 } }
const bob = { jid: '5511900000002@s.whatsapp.net', sender: { id: '5511900000002', deviceId: 0 } }
const senderName = (party: typeof alice) =>
	new SenderKeyName(group, { ...party.sender, toString: () => `${party.sender.id}.${party.sender.deviceId}` })

describe('deprecated lib/Signal/Group', () => {
	it('legacy sender -> core receiver', async () => {
		const legacyStore = makeLegacyStore()
		const name = senderName(alice)
		const skdm = await new GroupSessionBuilder(legacyStore).create(name)

		const receiver = makeRepository()
		await receiver.processSenderKeyDistributionMessage({
			authorJid: alice.jid,
			item: { groupId: group, axolotlSenderKeyDistributionMessage: skdm.serialize() }
		})

		const cipher = new GroupCipher(legacyStore, name)
		for (const text of ['first', 'second']) {
			const msg = await cipher.encrypt(Buffer.from(text))
			const plain = await receiver.decryptGroupMessage({ group, authorJid: alice.jid, msg })
			expect(Buffer.from(plain).toString()).toBe(text)
		}
	})

	it('core sender -> legacy receiver', async () => {
		const sender = makeRepository()
		const skdm = await sender.getSenderKeyDistributionMessage({ group, meId: bob.jid })

		const legacyStore = makeLegacyStore()
		const name = senderName(bob)
		await new GroupSessionBuilder(legacyStore).process(
			name,
			new SenderKeyDistributionMessage(null, null, null, null, skdm)
		)

		const cipher = new GroupCipher(legacyStore, name)
		for (const text of ['first', 'second']) {
			const { ciphertext } = await sender.encryptGroupMessage({ group, meId: bob.jid, data: Buffer.from(text) })
			expect(Buffer.from(await cipher.decrypt(ciphertext)).toString()).toBe(text)
		}
	})

	it('deriveSecrets matches the RFC 5869 test vector 1', () => {
		const ikm = Buffer.alloc(22, 0x0b)
		const salt = Buffer.from('000102030405060708090a0b0c', 'hex')
		const info = Buffer.from('f0f1f2f3f4f5f6f7f8f9', 'hex')
		const [first, second] = deriveSecrets(ikm, salt, info, 2)
		// The RFC's 42-byte OKM is a prefix of the 64-byte expansion.
		expect(Buffer.concat([first!, second!]).subarray(0, 42).toString('hex')).toBe(
			'3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865'
		)
	})

	it('warns once that the modules are deprecated', async () => {
		jest.resetModules()
		const emit = jest.spyOn(process, 'emitWarning').mockImplementation(() => {})
		try {
			await import('../../Signal/Group/sender-key-name')
			await import('../../Signal/Group/sender-key-record')
			const calls = emit.mock.calls.filter(([, opts]) => (opts as { code?: string })?.code === 'BAILEYS_SIGNAL_GROUP')
			expect(calls).toHaveLength(1)
		} finally {
			emit.mockRestore()
		}
	})
})
