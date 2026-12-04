import { createRequire } from 'node:module'
import { generateIdentityKeyPair, generatePreKey, generateRegistrationId, generateSignedPreKey } from '../src/index.js'
import type {
	KeyPair,
	LocalIdentity,
	PreKeyBundle,
	RecordRef,
	SignalStore,
	SignalWrites,
	SignedPreKeyPair,
	StoredSession
} from '../src/index.js'

const require = createRequire(import.meta.url)

/* eslint-disable @typescript-eslint/no-explicit-any */
/** libsignal-node 6.0.1, the GPL package, used only as a test peer. */
export const v6: any = require('libsignal-node-6')
export const v6Crypto: any = require('libsignal-node-6/src/crypto')
export const v6Curve: any = require('libsignal-node-6/src/curve')

/** Rows as a real store would hold them after a JSON round trip. */
const persist = <T>(value: T): T => {
	if (value instanceof Uint8Array) return new Uint8Array(value) as T
	return JSON.parse(JSON.stringify(value)) as T
}

/**
 * One device's key material and rows. Both a 7.x {@link SignalStore} and a
 * 6.x storage can be laid over the same rows, so a test can switch library
 * between messages the way a rollback or upgrade would.
 */
export class Party {
	readonly identity: KeyPair = generateIdentityKeyPair()
	readonly registrationId = generateRegistrationId()
	readonly signedPreKey = generateSignedPreKey(this.identity, 7)
	readonly preKeys = new Map<number, KeyPair>()
	readonly sessions = new Map<string, StoredSession>()
	readonly identities = new Map<string, Uint8Array>()
	readonly senderKeys = new Map<string, Uint8Array>()
	commits: SignalWrites[] = []
	locks: RecordRef[][] = []
	trust: (address: string, key: Uint8Array) => boolean = () => true

	constructor(readonly name: string) {
		for (let id = 1; id <= 3; id++) this.preKeys.set(id, generatePreKey(id).keyPair)
	}

	bundle(preKeyId: number | undefined = 1): PreKeyBundle {
		const preKey = preKeyId === undefined ? undefined : this.preKeys.get(preKeyId)
		return {
			registrationId: this.registrationId,
			identityKey: this.identity.public,
			signedPreKey: {
				keyId: this.signedPreKey.keyId,
				publicKey: this.signedPreKey.keyPair.public,
				signature: this.signedPreKey.signature
			},
			preKey: preKey && preKeyId !== undefined ? { keyId: preKeyId, publicKey: preKey.public } : undefined
		}
	}

	/** The 7.x store over this party's rows. */
	store(): SignalStore {
		const local: LocalIdentity = { identityKeyPair: this.identity, registrationId: this.registrationId }
		return {
			getLocalIdentity: () => local,
			loadSession: id => this.sessions.get(id),
			loadIdentity: id => this.identities.get(id),
			loadPreKey: id => this.preKeys.get(id),
			loadSignedPreKey: (id): SignedPreKeyPair | undefined =>
				id === this.signedPreKey.keyId
					? { keyPair: this.signedPreKey.keyPair, signature: this.signedPreKey.signature }
					: undefined,
			loadSenderKey: id => this.senderKeys.get(id),
			isTrustedIdentity: (address, key) => this.trust(address, key),
			transaction: async (records, work) => {
				this.locks.push([...records])
				return work()
			},
			commit: writes => {
				this.commits.push(writes)
				for (const [id, row] of Object.entries(writes.sessions ?? {})) {
					if (row === null) this.sessions.delete(id)
					else this.sessions.set(id, persist(row))
				}

				for (const [id, key] of Object.entries(writes.identities ?? {})) this.identities.set(id, persist(key))
				for (const id of Object.keys(writes.preKeys ?? {})) this.preKeys.delete(Number(id))
				for (const [id, row] of Object.entries(writes.senderKeys ?? {})) this.senderKeys.set(id, persist(row))
			}
		}
	}

	/** A libsignal-node 6.0.1 `SignalStorage` over the same rows. */
	storage6(): any {
		const pair = (kp: KeyPair) => ({ pubKey: Buffer.from(kp.public), privKey: Buffer.from(kp.private) })
		return {
			loadSession: async (id: string) => {
				const row = this.sessions.get(id)
				if (row instanceof Uint8Array) throw new Error('6.x cannot read a native session row')
				return row ? v6.SessionRecord.deserialize(persist(row)) : undefined
			},
			storeSession: async (id: string, record: any) => {
				this.sessions.set(id, persist(record.serialize()))
			},
			isTrustedIdentity: (id: string, key: Uint8Array) => this.trust(id, key),
			loadPreKey: async (id: number) => {
				const kp = this.preKeys.get(Number(id))
				return kp ? pair(kp) : undefined
			},
			removePreKey: (id: number) => {
				this.preKeys.delete(Number(id))
			},
			loadSignedPreKey: () => pair(this.signedPreKey.keyPair),
			getOurRegistrationId: () => this.registrationId,
			getOurIdentity: () => pair(this.identity)
		}
	}

	/** 6.x `initOutgoing` input for this party's bundle. */
	device6(preKeyId: number | undefined = 1): any {
		const bundle = this.bundle(preKeyId)
		return {
			registrationId: bundle.registrationId,
			identityKey: Buffer.from(bundle.identityKey),
			signedPreKey: {
				keyId: bundle.signedPreKey.keyId,
				publicKey: Buffer.from(bundle.signedPreKey.publicKey),
				signature: Buffer.from(bundle.signedPreKey.signature)
			},
			preKey: bundle.preKey && { keyId: bundle.preKey.keyId, publicKey: Buffer.from(bundle.preKey.publicKey) }
		}
	}
}

export const text = (value: string) => new TextEncoder().encode(value)
export const read = (value: Uint8Array) => new TextDecoder().decode(value)
