import type { LegacySessionRecord } from './legacy-session.js'

export type MaybePromise<T> = T | Promise<T>

/** An X25519 key pair. `public` may be 32 bytes or 33 with the 0x05 type byte. */
export type KeyPair = {
	public: Uint8Array
	private: Uint8Array
}

export type SignedPreKeyPair = {
	keyPair: KeyPair
	signature: Uint8Array
}

/** Our side of every session: the identity key pair and registration id. */
export type LocalIdentity = {
	identityKeyPair: KeyPair
	registrationId: number
}

/**
 * A session row as stores hold it: either the libsignal-node 6.x JSON shape
 * (the default write format, readable by 6.x) or the core's native bytes.
 */
export type StoredSession = LegacySessionRecord | Uint8Array

export type RecordType = 'session' | 'identity' | 'sender-key'

/** A row an operation reads or writes, named so a store can lock it. */
export type RecordRef = {
	type: RecordType
	id: string
}

/**
 * Everything one operation writes, handed to {@link SessionStore.commit} in a
 * single call so the store can persist it atomically. Absent maps mean the
 * operation did not touch that kind of record.
 */
export type SignalWrites = {
	/** Keyed by address string. `null` deletes the row. */
	sessions?: { [address: string]: StoredSession | null }
	/** Keyed by address string. */
	identities?: { [address: string]: Uint8Array }
	/** Keyed by pre-key id. Only deletions: a consumed one-time pre-key. */
	preKeys?: { [id: string]: null }
	/** Keyed by sender-key id (see `senderKeyId`). */
	senderKeys?: { [id: string]: Uint8Array }
}

type BaseStore = {
	/** Persist everything an operation changed. Throwing aborts the operation. */
	commit(writes: SignalWrites): MaybePromise<void>
	/**
	 * Run `work` with the listed rows locked, so concurrent operations on the
	 * same rows serialize. Without it the library serializes per row id inside
	 * this process only.
	 */
	transaction?<T>(records: readonly RecordRef[], work: () => Promise<T>): Promise<T>
}

/** The records a 1:1 session operation reads. */
export type SessionStore = BaseStore & {
	getLocalIdentity(): MaybePromise<LocalIdentity>
	loadSession(address: string): MaybePromise<StoredSession | null | undefined>
	/** The identity key last seen for this address, if any. */
	loadIdentity(address: string): MaybePromise<Uint8Array | null | undefined>
	loadPreKey(id: number): MaybePromise<KeyPair | null | undefined>
	loadSignedPreKey(id: number): MaybePromise<SignedPreKeyPair | null | undefined>
	/**
	 * Called when an operation would record a new or changed identity key for
	 * a peer. Return false to refuse it; the operation then throws
	 * `UntrustedIdentityError` and writes nothing. Omit to trust on first use.
	 */
	isTrustedIdentity?(address: string, identityKey: Uint8Array, direction: 'sending' | 'receiving'): MaybePromise<boolean>
}

/** The records a group (sender-key) operation reads. */
export type SenderKeyStore = BaseStore & {
	loadSenderKey(id: string): MaybePromise<Uint8Array | null | undefined>
}

export type SignalStore = SessionStore & SenderKeyStore

/** pino-compatible: structured object first, message last. */
export type SignalLogger = {
	warn(obj: object, msg: string): void
	info?(obj: object, msg: string): void
}

export type SignalOptions = {
	/**
	 * How updated sessions are written. `'legacy'` (default) keeps the
	 * libsignal-node 6.x JSON shape, so a store can be read by 6.x again.
	 * `'native'` writes the core's own record bytes. Reads accept both.
	 */
	sessionFormat?: 'legacy' | 'native'
	/** Same choice for sender-key records. Defaults to `'legacy'`. */
	senderKeyFormat?: 'legacy' | 'native'
	/**
	 * Called when our own sender key could not be read and a new one takes its
	 * place, before that is saved. The members only have the old key, so forget
	 * who has it and send all of them the new distribution message.
	 */
	onSenderKeyReplaced?: () => void | Promise<void>
	/** Called before saving our new sender key when the store returned no record. */
	onSenderKeyCreated?: () => void | Promise<void>
	logger?: SignalLogger
}
