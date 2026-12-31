/**
 * 1:1 sessions. Every operation follows one shape: lock the peer's rows, read
 * them into a snapshot, run the core on it, and hand everything the core
 * changed to `store.commit` in one call. Nothing is written when any step
 * fails, so a store never holds a half-applied ratchet step.
 */
import type { ProtocolAddress, SignalChanges, SignalSnapshot } from 'baileys-core'
import {
	decryptPreKeyWithSnapshot,
	decryptWhisperWithSnapshot,
	encryptWithSnapshot,
	processBundleWithSnapshot
} from 'baileys-core'
import { addressToString, type SignalAddress } from './address.js'
import { view } from './bytes.js'
import { fromCoreError, SignalError, UntrustedIdentityError } from './errors.js'
import { isLegacySessionRecord, legacySkippedKeyLimit } from './legacy-session.js'
import { toTypedRecord } from './legacy-session-codec.js'
import { hasWrites, withCoreAddress, withLock } from './lock.js'
import { readPreKeyHeader } from './prekey-header.js'
import { buildSessionFromBundle } from './session-bundle.js'
import { hasOpenSession, toStoredSession } from './session-format.js'
import { stepSession } from './session-step.js'
import type { LocalIdentity, SessionStore, SignalOptions, SignalWrites, StoredSession } from './store.js'

export type MessageType = 'pkmsg' | 'msg'

export type EncryptedMessage = {
	/** `pkmsg` while the session still waits for the peer's first reply. */
	type: MessageType
	ciphertext: Uint8Array
}

/** A peer's published keys, as fetched from the server. */
export type PreKeyBundle = {
	registrationId: number
	identityKey: Uint8Array
	signedPreKey: { keyId: number; publicKey: Uint8Array; signature: Uint8Array }
	preKey?: { keyId: number; publicKey: Uint8Array }
}

type Direction = 'sending' | 'receiving'

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

type Rows = [
	local: LocalIdentity,
	stored: StoredSession | null | undefined,
	peerIdentity: Uint8Array | null | undefined
]

const prepare = async (
	store: SessionStore,
	id: string,
	options: SignalOptions,
	ciphertext?: Uint8Array,
	rows?: Rows
): Promise<SignalSnapshot> => {
	const [local, stored, peerIdentity] =
		rows ?? (await Promise.all([store.getLocalIdentity(), store.loadSession(id), store.loadIdentity(id)]))
	const snapshot: SignalSnapshot = {
		identity: { public: local.identityKeyPair.public, private: local.identityKeyPair.private },
		registrationId: local.registrationId,
		projectLegacySession: (options.sessionFormat ?? 'legacy') === 'legacy'
	}
	if (peerIdentity) snapshot.peerIdentity = peerIdentity

	if (isLegacySessionRecord(stored)) {
		try {
			snapshot.legacySession = { record: toTypedRecord(stored) }
			const limit = legacySkippedKeyLimit(stored)
			if (limit !== undefined) snapshot.legacySession.skippedKeyLimit = limit
		} catch (error) {
			options.logger?.warn({ address: id, err: error }, 'stored session is unreadable, treating it as absent')
		}
	} else if (stored) {
		snapshot.session = stored
	}

	if (ciphertext) {
		const { preKeyId, signedPreKeyId } = readPreKeyHeader(ciphertext)
		const [preKey, signedPreKey] = await Promise.all([
			preKeyId === undefined ? undefined : store.loadPreKey(preKeyId),
			store.loadSignedPreKey(signedPreKeyId ?? 0)
		])
		if (preKey && preKeyId !== undefined) {
			snapshot.preKeys = [{ id: preKeyId, keyPair: { public: preKey.public, private: preKey.private } }]
		}

		if (signedPreKey) {
			const { keyPair, signature } = signedPreKey
			snapshot.signedPreKeys = [
				{
					id: signedPreKeyId ?? 0,
					keyPair: { public: keyPair.public, private: keyPair.private },
					signature
				}
			]
		}
	}

	return snapshot
}

const toWrites = (id: string, changes: SignalChanges, options: SignalOptions): SignalWrites => {
	const writes: SignalWrites = {}
	if (changes.sessionCleared) {
		writes.sessions = { [id]: null }
	} else if (changes.legacySession) {
		writes.sessions = { [id]: toStoredSession(changes.legacySession) }
	} else if (changes.session) {
		if ((options.sessionFormat ?? 'legacy') === 'legacy') {
			throw new SignalError('PROTOCOL_ERROR', 'the core returned a native session for a legacy store')
		}

		writes.sessions = { [id]: view(changes.session) }
	}

	if (changes.identity) writes.identities = { [id]: view(changes.identity) }
	if (changes.removedPreKeyId !== undefined) writes.preKeys = { [changes.removedPreKeyId]: null }
	return writes
}

type Stepped = { output: Uint8Array; pkmsg?: true }
const EMPTY_STEP: Stepped = { output: new Uint8Array(0) }

/**
 * The shared lock → snapshot → core → commit sequence. `run` may throw core
 * errors; they come out as {@link SignalError}s. With a `payload`, the next
 * message of an open session skips the snapshot.
 */
const runSession = <T extends { changes: SignalChanges }>(
	store: SessionStore,
	address: SignalAddress,
	options: SignalOptions,
	direction: Direction,
	run: (snapshot: SignalSnapshot, handle: ProtocolAddress) => Promise<T>,
	prekeyMessage?: Uint8Array,
	payload?: Uint8Array,
	bundle?: PreKeyBundle
): Promise<T | Stepped> => {
	const id = addressToString(address)
	return withLock(
		store,
		[
			{ type: 'session', id },
			{ type: 'identity', id }
		],
		async () => {
			let rows: Rows | undefined
			const validAddress =
				typeof address.name === 'string' &&
				!address.name.includes('.') &&
				typeof address.deviceId === 'number' &&
				Number.isInteger(address.deviceId) &&
				address.deviceId >= 0 &&
				address.deviceId <= 0xffff_ffff
			// A fast path needs no address handle. Leave invalid inputs to the core constructor.
			if (payload && (options.sessionFormat ?? 'legacy') === 'legacy' && validAddress) {
				rows = await Promise.all([store.getLocalIdentity(), store.loadSession(id), store.loadIdentity(id)])
				const [local, stored, peerIdentity] = rows
				if (isLegacySessionRecord(stored)) {
					const step = stepSession(stored, local, peerIdentity, direction === 'sending', payload)
					if (step) {
						await store.commit({ sessions: { [id]: step.row } })
						return step
					}
				}
			} else if (
				bundle &&
				validAddress &&
				(options.sessionFormat === undefined ||
					options.sessionFormat === 'legacy' ||
					options.sessionFormat === 'native')
			) {
				rows = await Promise.all([store.getLocalIdentity(), store.loadSession(id), store.loadIdentity(id)])
				const [local, stored, peerIdentity] = rows
				if (stored == null) {
					const session = buildSessionFromBundle(local, peerIdentity, bundle, options.sessionFormat ?? 'legacy')
					if (session) {
						const writes: SignalWrites = { sessions: { [id]: session } }
						if (peerIdentity == null) {
							const identity = new Uint8Array(bundle.identityKey)
							if (store.isTrustedIdentity && !(await store.isTrustedIdentity(id, identity, 'sending'))) {
								throw new UntrustedIdentityError(id, identity)
							}

							writes.identities = { [id]: identity }
						}

						await store.commit(writes)
						return EMPTY_STEP
					}
				}
			}

			const snapshot = await prepare(store, id, options, prekeyMessage, rows)
			const result = await withCoreAddress(address, async handle => {
				try {
					return await run(snapshot, handle)
				} catch (error) {
					const failure = fromCoreError(error)
					// A 6.x row the core cannot import is treated as absent, as a
					// missing row would be. Too large a backlog is not: dropping
					// it would lose messages the peer already sent.
					if (
						!snapshot.legacySession ||
						failure.code !== 'INVALID_SESSION' ||
						!failure.message.startsWith('snapshot.legacySession:')
					) {
						throw failure
					}

					options.logger?.warn({ address: id, err: failure }, 'stored session is unreadable, treating it as absent')
					delete snapshot.legacySession
					try {
						return await run(snapshot, handle)
					} catch (retryError) {
						throw fromCoreError(retryError)
					}
				}
			})

			const { changes } = result
			if (changes.identity && store.isTrustedIdentity) {
				const identity = view(changes.identity)
				if (!(await store.isTrustedIdentity(id, identity, direction))) {
					throw new UntrustedIdentityError(id, identity)
				}
			}

			if (changes.sessionCleared) {
				options.logger?.info?.({ address: id }, 'identity key changed, session will be re-established')
			}

			const writes = toWrites(id, changes, options)
			if (hasWrites(writes)) await store.commit(writes)
			return result
		}
	)
}

type SnapshotRun<T> = (snapshot: SignalSnapshot, handle: ProtocolAddress) => Promise<T>

/**
 * For an operation that carries everything a new session needs: a stored native
 * row the core cannot read is replaced rather than leaving the conversation
 * stuck on it.
 */
const replacingUnreadableRow =
	<T>(address: SignalAddress, options: SignalOptions, run: SnapshotRun<T>): SnapshotRun<T> =>
	async (snapshot, handle) => {
		try {
			return await run(snapshot, handle)
		} catch (error) {
			if (!snapshot.session || !errorText(error).startsWith('snapshot.session:')) throw error
			options.logger?.warn(
				{ address: addressToString(address) },
				'stored session is unreadable, building a new one in its place'
			)
			return run({ ...snapshot, session: undefined }, handle)
		}
	}

/** Encrypts for an established session. Throws `NO_SESSION` without one. */
export const encrypt = async (
	store: SessionStore,
	address: SignalAddress,
	plaintext: Uint8Array,
	options: SignalOptions = {}
): Promise<EncryptedMessage> => {
	const result = await runSession(
		store,
		address,
		options,
		'sending',
		(snapshot, handle) => encryptWithSnapshot(snapshot, handle, plaintext),
		undefined,
		plaintext
	)
	if ('output' in result) return { type: result.pkmsg ? 'pkmsg' : 'msg', ciphertext: view(result.output) }
	return { type: result.messageType === 3 ? 'pkmsg' : 'msg', ciphertext: view(result.ciphertext) }
}

/**
 * Decrypts a `pkmsg` (which may start a session) or a `msg`. Consumes the
 * message key, so a second decrypt of the same ciphertext throws
 * `DUPLICATE_MESSAGE`.
 */
export const decrypt = async (
	store: SessionStore,
	address: SignalAddress,
	message: EncryptedMessage,
	options: SignalOptions = {}
): Promise<Uint8Array> => {
	const { type, ciphertext } = message
	if (type !== 'pkmsg' && type !== 'msg') {
		throw new SignalError('INVALID_MESSAGE', `unknown message type: ${String(type)}`)
	}

	const result = await runSession(
		store,
		address,
		options,
		'receiving',
		type === 'msg'
			? (snapshot, handle) => decryptWhisperWithSnapshot(snapshot, handle, ciphertext)
			: replacingUnreadableRow(address, options, (snapshot, handle) =>
					decryptPreKeyWithSnapshot(snapshot, handle, ciphertext)
				),
		type === 'pkmsg' ? ciphertext : undefined,
		type === 'msg' ? ciphertext : undefined
	)
	return view('output' in result ? result.output : result.plaintext)
}

/**
 * Starts an outgoing session from a peer's bundle. The next {@link encrypt}
 * produces a `pkmsg`. An existing session is kept as a previous state.
 */
export const processPreKeyBundle = async (
	store: SessionStore,
	address: SignalAddress,
	bundle: PreKeyBundle,
	options: SignalOptions = {}
): Promise<void> => {
	await runSession(
		store,
		address,
		options,
		'sending',
		replacingUnreadableRow(address, options, (snapshot, handle) =>
			processBundleWithSnapshot(snapshot, handle, {
				registrationId: bundle.registrationId,
				identityKey: bundle.identityKey,
				preKey: bundle.preKey ? { keyId: bundle.preKey.keyId, publicKey: bundle.preKey.publicKey } : undefined,
				signedPreKey: {
					keyId: bundle.signedPreKey.keyId,
					publicKey: bundle.signedPreKey.publicKey,
					signature: bundle.signedPreKey.signature
				}
			})
		),
		undefined,
		undefined,
		bundle
	)
}

/** True when the stored row for `address` has a session that can send. */
export const hasSession = async (store: SessionStore, address: SignalAddress): Promise<boolean> =>
	hasOpenSession(await store.loadSession(addressToString(address)))

/** Deletes the session rows for the given addresses in one commit. */
export const deleteSession = async (
	store: SessionStore,
	addresses: SignalAddress | readonly SignalAddress[]
): Promise<void> => {
	const ids = (Array.isArray(addresses) ? addresses : [addresses as SignalAddress]).map(addressToString)
	if (!ids.length) return
	await withLock(
		store,
		ids.map(id => ({ type: 'session' as const, id })),
		async () => {
			await store.commit({ sessions: Object.fromEntries(ids.map(id => [id, null])) })
		}
	)
}
