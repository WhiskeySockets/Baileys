import { randomBytes } from 'crypto'
import { makeLibSignalRepository } from '../../Signal/libsignal'
import type { AuthenticationCreds, SignalDataSet, SignalKeyStore, WhatsmeowLayout } from '../../Types'
import { addTransactionCapability, initAuthCreds } from '../../Utils/auth-utils'
import { getNextPreKeys } from '../../Utils/signal'
import { notePhoneNumber } from '../../Utils/whatsmeow-store/lid-rows'
import { jidDecode } from '../../WABinary'
import { silent, type TestDatabase } from './whatsmeow-database'

export const base64 = (bytes: Uint8Array | string) => Buffer.from(bytes as Uint8Array).toString('base64')
export const bytes = (text: string) => Buffer.from(text, 'base64')
const pad = (text: string) => Buffer.concat([Buffer.from(text), Buffer.from([1])])
const unpad = (padded: Uint8Array) =>
	Buffer.from(padded.subarray(0, padded.length - padded[padded.length - 1]!)).toString()

export type Message = { type: 'pkmsg' | 'msg'; data: string }
export type GroupMessage = { distribution: string; data: string }
export type Bundle = {
	registrationId: number
	identity: string
	signedId: number
	signedKey: string
	signature: string
	preKeyId: number
	preKey: string
}

/** One account in one of the libraries, with what a chat needs. */
export type Side = {
	encrypt(to: string, text: string, bundle?: Bundle): Promise<Message>
	decrypt(from: string, message: Message): Promise<string>
	encryptGroup(group: string, text: string): Promise<GroupMessage>
	/** Saves the sender's key first, as both libraries do when a message carries one. */
	decryptGroup(group: string, from: string, message: Partial<GroupMessage>): Promise<string>
	/** What others need to write to this account, with a new one-time key. */
	bundle(): Promise<Bundle>
}

export const baileysSide = (creds: AuthenticationCreds, keys: SignalKeyStore) => {
	const store = addTransactionCapability(keys, silent, { maxCommitRetries: 2, delayBetweenTriesMs: 5 })
	const repository = makeLibSignalRepository({ creds, keys: store }, silent)
	const side: Side = {
		encrypt: async (jid, text, bundle) => {
			if (bundle) {
				await repository.injectE2ESession({
					jid,
					session: {
						registrationId: bundle.registrationId,
						identityKey: signalKey(bundle.identity),
						signedPreKey: {
							keyId: bundle.signedId,
							publicKey: signalKey(bundle.signedKey),
							signature: bytes(bundle.signature)
						},
						preKey: { keyId: bundle.preKeyId, publicKey: signalKey(bundle.preKey) }
					}
				})
			}

			const { type, ciphertext } = await repository.encryptMessage({ jid, data: pad(text) })
			return { type, data: base64(ciphertext) }
		},
		decrypt: async (jid, { type, data }) =>
			unpad(await repository.decryptMessage({ jid, type, ciphertext: bytes(data) })),
		encryptGroup: async (group, text) => {
			const { ciphertext, senderKeyDistributionMessage } = await repository.encryptGroupMessage({
				group,
				meId: creds.me!.lid!,
				data: pad(text)
			})
			return { distribution: base64(senderKeyDistributionMessage), data: base64(ciphertext) }
		},
		decryptGroup: async (group, authorJid, { distribution, data }) => {
			if (distribution) {
				await repository.processSenderKeyDistributionMessage({
					authorJid,
					item: { groupId: group, axolotlSenderKeyDistributionMessage: bytes(distribution) }
				})
			}

			return data ? unpad(await repository.decryptGroupMessage({ group, authorJid, msg: bytes(data) })) : ''
		},
		bundle: async () => {
			const { update, preKeys } = await getNextPreKeys({ creds, keys: store }, 1)
			Object.assign(creds, update, { firstUnuploadedPreKeyId: update.nextPreKeyId })
			const [preKeyId, preKey] = Object.entries(preKeys)[0]!
			return {
				registrationId: creds.registrationId,
				identity: base64(creds.signedIdentityKey.public),
				signedId: creds.signedPreKey.keyId,
				signedKey: base64(creds.signedPreKey.keyPair.public),
				signature: base64(creds.signedPreKey.signature),
				preKeyId: Number(preKeyId),
				preKey: base64(preKey.public)
			}
		}
	}
	return { ...side, repository, keys: store }
}

const signalKey = (key: string) => {
	const raw = bytes(key)
	return raw.length === 33 ? raw : Buffer.concat([Buffer.from([5]), raw])
}

/** What the phone and the server add to credentials when a device is linked. The signatures are random. */
export const pair = (creds: AuthenticationCreds, jid: string, lid: string) =>
	Object.assign(creds, {
		me: { id: jid, lid, name: `Name of ${jidDecode(jid)!.user}` },
		account: {
			details: randomBytes(20),
			accountSignatureKey: randomBytes(32),
			accountSignature: randomBytes(64),
			deviceSignature: randomBytes(64)
		},
		platform: 'smba'
	} satisfies Partial<AuthenticationCreds>)

/** An account whose records are in memory. */
export const openInMemory = (whatsmeowLayout = false, jid = '111:5@s.whatsapp.net', lid = '9111:5@lid') => {
	const records: Record<string, Record<string, unknown>> = {}
	const layout: WhatsmeowLayout = { sessions: new Map(), senderKeys: new Set() }
	const store: SignalKeyStore = {
		...(whatsmeowLayout ? { whatsmeowLayout: layout } : {}),
		get: async (type, ids) =>
			Object.fromEntries(ids.flatMap(id => (records[type]?.[id] ? [[id, records[type][id]]] : []))) as never,
		set: async (data: SignalDataSet) => {
			for (const [type, changes] of Object.entries(data)) {
				const of = (records[type] ??= {})
				for (const [id, value] of Object.entries(changes)) {
					if (value) of[id] = value
					else delete of[id]
					if (!value) continue
					if (type === 'session' || type === 'identity-key') notePhoneNumber(layout, 'sessions', id.replace('.', ':'))
					if (type === 'sender-key') notePhoneNumber(layout, 'senderKeys', id.split('::').slice(1).join(':'))
				}
			}
		}
	}
	const creds = pair(initAuthCreds(), jid, lid)
	return { ...baileysSide(creds, store), records, store }
}

/** Opens an account in Baileys the way a socket does. */
export const openInBaileys = async (database: Pick<TestDatabase, 'openStore'>, id: string) => {
	const store = await database.openStore()
	const { state, saveCreds, close } = await store.account(id)
	const replaced: Error[] = []
	const keys = state.keys.claim!(error => replaced.push(error))
	return {
		...baileysSide(state.creds, keys),
		creds: state.creds,
		store,
		saveCreds,
		replaced,
		close: async () => {
			await saveCreds()
			await close()
			await store.close()
		}
	}
}
