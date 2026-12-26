import { Boom } from '@hapi/boom'
import type { LegacySnapshotSession } from 'baileys-core'
import {
	hasLogger,
	importLegacySessionRecordV1,
	projectLegacySessionRecordV1,
	readSessionSkippedKeyLimit,
	SessionRecord,
	setLogger
} from 'baileys-core'
import {
	addressToString,
	createSenderKeyDistribution,
	decrypt,
	deleteSession as deleteSignalSessions,
	encrypt,
	groupDecrypt,
	groupEncrypt,
	isSignalError,
	parseAddress,
	processPreKeyBundle,
	processSenderKeyDistribution,
	type RecordRef as SignalRecordRef,
	type RecordType,
	senderKeyId,
	type SignalAddress,
	type SignalOptions,
	type SignalStore,
	type SignalWrites,
	type StoredSession
} from 'libsignal'
import {
	hasOpenLegacySession,
	hasOpenSession,
	isLegacySessionRecord,
	type LegacySessionRecord,
	legacySkippedKeyLimit,
	toStoredSession as toLegacyRow,
	toTypedRecord
} from 'libsignal/session-format'
import { proto } from 'protococktail'
import type {
	LIDMapping,
	RecordRef,
	SignalAuthState,
	SignalDataSet,
	SignalDataType,
	SignalDataTypeMap,
	SignalKeyStoreWithRecordTransaction,
	SignalKeyStoreWithTransaction
} from '../Types'
import type { SignalRepositoryWithLIDStore } from '../Types/Signal'
import { generateSignalPubKey } from '../Utils/crypto'
import { MISSING_KEYS_ERROR_TEXT } from '../Utils/decode-wa-message'
import type { ILogger } from '../Utils/logger'
import { isHostedLidUser, isHostedPnUser, isLidUser, isPnUser, jidDecode, jidEncode, WAJIDDomains } from '../WABinary'
import { LIDMappingStore } from './lid-mapping'

/** Resolve before locking so PN and LID operations lock the same storage row. */
async function resolveSignalAddressId(id: string, lidMapping: LIDMappingStore): Promise<string> {
	if (!id.includes('.')) return id

	const [deviceId, device] = id.split('.')
	const [user, domainType_] = deviceId!.split('_')
	const domainType = parseInt(domainType_ || '0')

	if (domainType === WAJIDDomains.LID || domainType === WAJIDDomains.HOSTED_LID) return id

	const pnJid = `${user!}${device !== '0' ? `:${device}` : ''}@${domainType === WAJIDDomains.HOSTED ? 'hosted' : 's.whatsapp.net'}`
	const lidForPN = await lidMapping.getLIDForPN(pnJid)
	if (lidForPN) {
		return addressId(lidForPN)
	}

	return id
}

/** group (`123-456@g.us`, `120363...@g.us`) and broadcast (`status@broadcast`, `123@broadcast`) JIDs */
const SENDER_KEY_GROUP_ID = /^(?:\d+(?:-\d+)?@g\.us|(?:status|\d+)@broadcast)$/

/**
 * The JS libsignal reported an already-consumed message key as
 * `MISSING_KEYS_ERROR_TEXT`, which the receive path matches to ACK the stanza
 * (487) instead of asking the peer to resend. libsignal 7 reports the same case
 * as `DUPLICATE_MESSAGE`, so map it back onto the text messages-recv
 * understands. Without this a redelivered ciphertext drives a pointless
 * retry/resend loop.
 */
function normalizeDecryptError(error: unknown): Error {
	if (isSignalError(error, 'DUPLICATE_MESSAGE')) {
		return new Boom(MISSING_KEYS_ERROR_TEXT, { data: { cause: error.message } })
	}

	return error instanceof Error ? error : new Error(String(error))
}

function toStoredSession(session: LegacySnapshotSession): SignalDataTypeMap['session'] {
	return toLegacyRow(session) as unknown as SignalDataTypeMap['session']
}

function projectSessionForMigration(session: Uint8Array, logger: ILogger): SignalDataTypeMap['session'] {
	try {
		const projection = projectLegacySessionRecordV1(session)
		if (projection.status === 'projected') {
			return toStoredSession({ record: projection.record, skippedKeyLimit: readSessionSkippedKeyLimit(session) })
		}

		logger.warn({ issue: projection.issue }, 'moving existing native session to LID')
	} catch (error) {
		logger.warn({ err: error }, 'moving existing native session to LID')
	}

	// Once PN lookups resolve to LID, the original bytes must be reachable there.
	return session
}

export function makeLibSignalRepository(
	auth: SignalAuthState,
	logger: ILogger,
	pnToLIDFunc?: (jids: string[]) => Promise<LIDMapping[] | undefined>,
	onMappingUpdate?: (mapping: LIDMapping) => void
): SignalRepositoryWithLIDStore {
	if (!hasLogger()) {
		setLogger(logger)
	}

	const lidMapping = new LIDMappingStore(
		auth.keys as SignalKeyStoreWithTransaction,
		logger,
		pnToLIDFunc,
		onMappingUpdate
	)
	const loadRow = sessionRowLoader(auth, lidMapping)
	const loadSession = async (id: string): Promise<Uint8Array | null> => {
		try {
			const row = await loadRow(id)
			return isLegacySessionRecord(row) ? importOpenLegacyRow(row, auth.creds) : (row ?? null)
		} catch {
			return null
		}
	}

	/**
	 * 6.x rows the core wrote or has imported once, so each is converted at most once. A row that looks open but cannot
	 * be imported has no usable session. It is tried again each time, as someone may repair it. A row the store replaced
	 * is a different object and is checked again.
	 */
	const readableRows = new WeakSet<object>()

	// Baileys' `addTransactionCapability` returns a store with `transactWith`
	// implemented; narrow to the record-transaction variant so the internal
	// call sites don't have to null-check the (publicly optional) method.
	const parsedKeys = auth.keys as SignalKeyStoreWithRecordTransaction

	// 6.x never wrote `device-list`, so for its contacts the session ids are
	// the only record of which devices we talk to. Built once, on the first
	// migration that needs it, from stores that can list ids.
	let legacyPnDevices: Promise<Map<string, string[]>> | undefined
	const devicesFromSessionIds = (user: string): Promise<string[] | undefined> => {
		const listIds = auth.keys.listIds?.bind(auth.keys)
		if (!listIds) return Promise.resolve(undefined)
		legacyPnDevices ??= (async () => {
			const index = new Map<string, string[]>()
			for await (const id of listIds('session')) {
				const match = /^(\d+)\.(\d+)$/.exec(id)
				if (!match) continue
				const [, pnUser, device] = match
				const devices = index.get(pnUser!)
				if (devices) devices.push(device!)
				else index.set(pnUser!, [device!])
			}

			return index
		})().catch(error => {
			legacyPnDevices = undefined
			throw error
		})
		return legacyPnDevices.then(index => index.get(user))
	}

	const isReadableOpenRow = (row: LegacySessionRecord): boolean => {
		try {
			if (readableRows.has(row)) return hasOpenLegacySession(row)
			if (!importOpenLegacyRow(row, auth.creds)) return false
		} catch {
			return false
		}

		readableRows.add(row)
		return true
	}

	/** whether a stored row holds a session that can send; throws when it can't be read */
	const checkSession = (row: StoredSession | null | undefined): { exists: boolean; reason?: string } => {
		if (!row) {
			return { exists: false, reason: 'no session' }
		}

		if (isLegacySessionRecord(row)) {
			if (!isReadableOpenRow(row)) {
				return { exists: false, reason: 'no session' }
			}

			return { exists: true }
		}

		const record = SessionRecord.deserialize(row)
		try {
			return record.haveOpenSession() ? { exists: true } : { exists: false, reason: 'no open session' }
		} finally {
			record.free()
		}
	}

	const hasUsableSession = (row: StoredSession | null | undefined) => {
		try {
			return checkSession(row).exists
		} catch {
			return false
		}
	}

	const store = new RepositoryStore(auth.creds, parsedKeys, readableRows, 'default')
	const options = { logger }

	const repository: SignalRepositoryWithLIDStore = {
		supportsStatusSessions: true,
		async decryptGroupMessage({ group, authorJid, msg }) {
			try {
				return await groupDecrypt(store, group, jidToSignalProtocolAddress(authorJid), msg, options)
			} catch (error) {
				throw normalizeDecryptError(error)
			}
		},
		async processSenderKeyDistributionMessage({ item, authorJid }) {
			const { groupId, axolotlSenderKeyDistributionMessage: distribution } = item
			if (!groupId) {
				throw new Error('Group ID is required for sender key distribution message')
			}

			// groupId comes from the sender and becomes part of a key store id (a file name in
			// useMultiFileAuthState), so only accept well-formed group and broadcast JIDs
			if (!SENDER_KEY_GROUP_ID.test(groupId)) {
				throw new Error('Invalid group ID in sender key distribution message')
			}

			if (!distribution) {
				throw new Error('Sender key distribution message is required')
			}

			return processSenderKeyDistribution(store, groupId, jidToSignalProtocolAddress(authorJid), distribution, options)
		},
		async decryptMessage({ jid, type, ciphertext, sessionScope }) {
			if (sessionScope !== undefined && sessionScope !== 'status') {
				throw new Error('Unsupported session scope')
			}

			const address = await wireAddress(jid, lidMapping)
			try {
				if (sessionScope === 'status' && type === 'pkmsg') {
					return await decryptStatusHandshake(store, address, ciphertext, options)
				}

				return await decrypt(
					sessionScope === 'status' ? store.forStatus() : store,
					address,
					{ type, ciphertext },
					options
				)
			} catch (error) {
				throw normalizeDecryptError(error)
			}
		},

		async encryptMessage({ jid, data }) {
			const { type, ciphertext } = await encrypt(store, await wireAddress(jid, lidMapping), data, options)
			return { type, ciphertext }
		},

		async encryptGroupMessage({ group, meId, data }) {
			return groupEncrypt(store, group, jidToSignalProtocolAddress(meId), data, options)
		},

		async getSenderKeyDistributionMessage({ group, meId }) {
			return createSenderKeyDistribution(store, group, jidToSignalProtocolAddress(meId), options)
		},

		async hasSenderKey({ group, meId }) {
			const senderName = senderKeyId(group, jidToSignalProtocolAddress(meId))
			const { [senderName]: key } = await auth.keys.get('sender-key', [senderName])
			return !!key
		},

		async getSessionInfo(jid) {
			const addr = addressId(jid)
			const serialized = await loadSession(addr)
			if (!serialized) {
				return null
			}

			try {
				const { currentSession } = proto.RecordStructure.decode(serialized)
				const baseKey = currentSession?.aliceBaseKey
				const registrationId = currentSession?.remoteRegistrationId
				if (!baseKey?.length || typeof registrationId !== 'number') {
					return null
				}

				return { baseKey: new Uint8Array(baseKey), registrationId }
			} catch (error) {
				logger.debug({ jid, err: error }, 'failed to decode session record for session info')
				return null
			}
		},

		async injectE2ESession({ jid, session, onlyIfMissing }) {
			const address = await wireAddress(jid, lidMapping)
			const setUp = (sessionStore: SignalStore = store) => {
				logger.trace({ jid }, 'injecting E2EE session')
				return processPreKeyBundle(
					sessionStore,
					address,
					{
						registrationId: session.registrationId,
						identityKey: session.identityKey,
						preKey: session.preKey ? { keyId: session.preKey.keyId, publicKey: session.preKey.publicKey } : undefined,
						signedPreKey: {
							keyId: session.signedPreKey.keyId,
							publicKey: session.signedPreKey.publicKey,
							signature: session.signedPreKey.signature
						}
					},
					options
				)
			}

			if (!onlyIfMissing) return setUp()

			// checked under the locks the setup takes, so two answers can't both set up a session
			const id = addressToString(address)
			await store.transaction(
				[
					{ type: 'session', id },
					{ type: 'identity', id }
				],
				async () => {
					const row = await store.loadSession(id)
					if (hasUsableSession(row)) {
						const identity = await store.loadIdentity(id)
						// an answer from before an identity change can have set up a session with the old identity
						if (!identity || sameBytes(withoutKeyType(identity), withoutKeyType(session.identityKey))) {
							logger.debug({ jid }, 'session was set up in the meantime, keeping it')
							return
						}
					}

					// The key store does not cache misses. This read belongs to this setup alone, under the same locks.
					const known = Object.create(store) as SignalStore
					known.loadSession = key => (key === id ? row : store.loadSession(key))
					await setUp(known)
				}
			)
		},

		jidToSignalProtocolAddress(jid) {
			return addressId(jid)
		},

		// Optimized direct access to LID mapping store
		lidMapping,

		async validateSession(jid: string, sessionScope?: 'status') {
			try {
				const row = await loadRow(addressId(jid), sessionScope === 'status').catch(() => undefined)

				return checkSession(row)
			} catch (error) {
				return { exists: false, reason: 'validation error' }
			}
		},

		async deleteSession(jids: string[], sessionScope?: 'default' | 'status') {
			if (!jids.length) return
			if (sessionScope !== undefined && sessionScope !== 'default' && sessionScope !== 'status') {
				throw new Error('Unsupported session deletion scope')
			}

			// Pre-resolve each JID to its wire address so the lock and the
			// deletion target the same row the session operations use.
			const addresses: SignalAddress[] = []
			for (const jid of jids) {
				addresses.push(await wireAddress(jid, lidMapping))
			}

			// Without a scope both ratchets go: callers reset a device, not one channel.
			if (sessionScope !== 'status') await deleteSignalSessions(store, addresses)
			if (sessionScope !== 'default') await deleteSignalSessions(store.forStatus(), addresses)
		},

		close() {
			lidMapping.close()
		},

		async pnsWithSession(pns) {
			const candidates = pns.flatMap(pn => {
				const { user, device = 0 } = jidDecode(pn) ?? {}
				if (!user) return []
				// like migrateSession: the primary device and the one the JID names
				const rows = [`${user}.0`, `${user}.${device}`]
				if (device === 99) rows.push(`${user}_${WAJIDDomains.HOSTED}.99`)
				return [{ pn, user, sessionIds: [...rows, ...rows.map(statusSessionId)] }]
			})
			const [deviceLists, sessions] = await Promise.all([
				parsedKeys.get('device-list', [...new Set(candidates.map(({ user }) => user))]),
				parsedKeys.get('session', [...new Set(candidates.flatMap(({ sessionIds }) => sessionIds))])
			])
			const found: string[] = []
			for (const { pn, user, sessionIds } of candidates) {
				if (deviceLists[user] || sessionIds.some(id => sessions[id]) || (await devicesFromSessionIds(user))) {
					found.push(pn)
				}
			}

			return found
		},

		async migrateSession(
			fromJid: string,
			toJid: string
		): Promise<{ migrated: number; skipped: number; total: number }> {
			if (!fromJid || (!isLidUser(toJid) && !isHostedLidUser(toJid))) return { migrated: 0, skipped: 0, total: 0 }
			if (!isPnUser(fromJid) && !isHostedPnUser(fromJid)) return { migrated: 0, skipped: 0, total: 1 }

			const pn = jidDecode(fromJid)!
			const lid = jidDecode(toJid)!
			const { [pn.user]: userDevices } = await parsedKeys.get('device-list', [pn.user])
			// No `device-list` (a 6.x store): take the devices from the stored
			// session ids, or at least the primary device.
			// Up to 7.3.0 each login replaced our own list with just this device. Every account has
			// device 0 (the phone), so a list without it is incomplete and is filled in the same way.
			const devices = new Set(
				userDevices?.includes('0')
					? userDevices
					: [...(userDevices ?? []), ...((await devicesFromSessionIds(pn.user)) ?? ['0'])]
			)
			devices.add(String(pn.device ?? 0))
			const sessionIds: string[] = []
			const routes: { plain: string; hosted?: string; target: string; device: string }[] = []
			for (const device of devices) {
				const id = Number(device)
				if (!Number.isInteger(id) || id < 0 || id > 0xffff_ffff) continue

				const plain = `${pn.user}.${device}`
				// The entry JID's domain says nothing about the other devices in the batch.
				const target = addressId(jidEncode(lid.user, id === 99 ? 'hosted.lid' : 'lid', id))
				// Device 99 historically used both a plain PN row and a hosted PN row.
				const hosted = id === 99 ? `${pn.user}_${WAJIDDomains.HOSTED}.${device}` : undefined
				// The status ratchet is a separate row and moves with its chat row.
				for (const row of [(rowId: string) => rowId, statusSessionId]) {
					const route = { plain: row(plain), hosted: hosted ? row(hosted) : undefined, target: row(target), device }
					routes.push(route)
					sessionIds.push(route.plain, route.target)
					if (route.hosted) sessionIds.push(route.hosted)
				}
			}

			const records: RecordRef[] = sessionIds.map(id => ({ type: 'session', id }))
			records.push({ type: 'device-list', id: pn.user })
			return parsedKeys.transactWith({ records }, async () => {
				const sessions = await parsedKeys.get('session', sessionIds)
				const updates: SignalDataSet['session'] = {}
				// Counted per device, so a chat and a status row of one device count once.
				const seenDevices = new Set<string>()
				const migratedDevices = new Set<string>()

				for (const { plain, hosted, target, device } of routes) {
					const plainSession = sessions[plain]
					const hostedSession = hosted ? sessions[hosted] : undefined
					if (!plainSession && !hostedSession) continue
					seenDevices.add(device)

					// A live LID takes precedence. A live hosted PN takes precedence over its plain alias.
					if (updates[target] || hasOpenSession(sessions[target])) continue
					const source = hosted && hasOpenSession(hostedSession) ? hosted : plain
					const session = sessions[source]
					if (!session || (source === plain && !hasOpenSession(session))) continue

					updates[target] = isLegacySessionRecord(session) ? session : projectSessionForMigration(session, logger)
					updates[source] = null
					migratedDevices.add(device)
				}

				const total = seenDevices.size
				const migrated = migratedDevices.size
				if (migrated) await parsedKeys.set({ session: updates })
				return { migrated, skipped: total - migrated, total }
			})
		}
	}

	return repository
}

const jidToSignalProtocolAddress = (jid: string): SignalAddress => {
	const decoded = jidDecode(jid)!
	const { user, device, server, domainType } = decoded

	if (!user) {
		throw new Error(
			`JID decoded but user is empty: "${jid}" -> user: "${user}", server: "${server}", device: ${device}`
		)
	}

	const signalUser = domainType !== WAJIDDomains.WHATSAPP ? `${user}_${domainType}` : user
	const finalDevice = device || 0

	if (device === 99 && decoded.server !== 'hosted' && decoded.server !== 'hosted.lid') {
		throw new Error('Unexpected non-hosted device JID with device 99. This ID seems invalid. ID:' + jid)
	}

	return { name: signalUser, deviceId: finalDevice }
}

const addressId = (jid: string): string => addressToString(jidToSignalProtocolAddress(jid))

/**
 * Releases around 6.17.16 stored a sender key as the bare array of state
 * structures, which the store hands back as a JS array rather than bytes. The
 * core reads the legacy record from its JSON text, so re-encode it. Message
 * keys without a seed (written as `{}` by those releases) cannot decrypt
 * anything and are dropped.
 */
const normalizeStoredSenderKey = (stored: unknown): Uint8Array => {
	if (!Array.isArray(stored)) return stored as Uint8Array
	const states = stored.map(state =>
		state && Array.isArray(state.senderMessageKeys)
			? { ...state, senderMessageKeys: state.senderMessageKeys.filter((k: { seed?: unknown }) => k?.seed) }
			: state
	)
	return Buffer.from(JSON.stringify(states))
}

/** libsignal's lock names for the Baileys key-store types they correspond to. */
const STORE_TYPES: { [type in RecordType]: SignalDataType } = {
	session: 'session',
	identity: 'identity-key',
	'sender-key': 'sender-key'
}

/**
 * Both scopes share the identity and lock both ratchets. Map directly to the
 * Baileys store so a normal chat write can pass its session map through.
 */
class RepositoryStore implements SignalStore {
	constructor(
		private readonly creds: SignalAuthState['creds'],
		private readonly keys: SignalKeyStoreWithRecordTransaction,
		private readonly readableRows: WeakSet<object>,
		private readonly scope: 'default' | 'status'
	) {}

	// Most repositories only use the chat scope. Both views lock the same rows.
	forStatus() {
		return new RepositoryStore(this.creds, this.keys, this.readableRows, 'status')
	}

	getLocalIdentity() {
		const { signedIdentityKey, registrationId } = this.creds
		return { identityKeyPair: { public: signedIdentityKey.public, private: signedIdentityKey.private }, registrationId }
	}

	async loadSession(id: string) {
		const key = this.scope === 'status' ? statusSessionId(id) : id
		return (await this.keys.get('session', [key]))[key]
	}

	async loadIdentity(id: string) {
		return (await this.keys.get('identity-key', [id]))[id]
	}

	async loadPreKey(id: number) {
		const { [id]: stored } = await this.keys.get('pre-key', [String(id)])
		return stored ? { public: stored.public, private: stored.private } : undefined
	}

	loadSignedPreKey(id: number) {
		const { keyId, keyPair, signature } = this.creds.signedPreKey
		return id === keyId ? { keyPair, signature } : undefined
	}

	async loadSenderKey(id: string) {
		const { [id]: key } = await this.keys.get('sender-key', [id])
		return key ? normalizeStoredSenderKey(key) : null
	}

	transaction<T>(refs: readonly SignalRecordRef[], work: () => Promise<T>) {
		const records: RecordRef[] = []
		for (const { type, id } of refs) {
			records.push({ type: STORE_TYPES[type], id })
			if (type === 'session') records.push({ type, id: statusSessionId(id) })
		}

		return this.keys.transactWith({ records }, work)
	}

	async commit(writes: SignalWrites) {
		const update: SignalDataSet = {}
		let sessions = writes.sessions
		if (this.scope === 'status' && sessions) {
			const scoped: NonNullable<SignalWrites['sessions']> = {}
			for (const [id, row] of Object.entries(sessions)) scoped[statusSessionId(id)] = row
			sessions = scoped
		}

		if (writes.identities) {
			// Replacing the identity through either scope voids its sibling in the same write.
			for (const [id, identity] of Object.entries(writes.identities)) {
				const previous = await this.loadIdentity(id)
				const sibling = this.scope === 'status' ? id : statusSessionId(id)
				if (previous && !sameBytes(previous, identity) && !(sessions && sibling in sessions)) {
					sessions = { ...sessions, [sibling]: null }
				}
			}
		}

		// The session goes first. A store that writes one type after the other and
		// stops here then has a session that puts the identity right on its next use.
		if (sessions) {
			update.session = sessions as SignalDataSet['session']
			for (const id in sessions) {
				const row = sessions[id]
				if (isLegacySessionRecord(row)) this.readableRows.add(row)
			}
		}

		if (writes.identities) update['identity-key'] = writes.identities
		if (writes.preKeys) update['pre-key'] = writes.preKeys
		if (writes.senderKeys) update['sender-key'] = writes.senderKeys
		return this.keys.set(update)
	}
}

/**
 * The address the session rows live under: a PN address resolves to its
 * LID once a mapping exists, so PN and LID operations share one row and lock.
 */
const wireAddress = async (jid: string, lidMapping: LIDMappingStore): Promise<SignalAddress> =>
	parseAddress(await resolveSignalAddressId(addressId(jid), lidMapping))

/**
 * A sender may mark a status as status-scoped yet build it on the chat session it
 * already has with us. Its one-time pre-key was consumed when that chat session
 * began, so the absent status row cannot open it. Only that case is redirected:
 * no status session yet, and a handshake matching a retained chat session.
 */
async function decryptStatusHandshake(
	store: RepositoryStore,
	address: SignalAddress,
	ciphertext: Uint8Array,
	options: SignalOptions & { logger: ILogger }
) {
	const statusStore = store.forStatus()
	const id = addressToString(address)
	const message = { type: 'pkmsg' as const, ciphertext }
	return statusStore.transaction(
		[
			{ type: 'session', id },
			{ type: 'identity', id }
		],
		async () => {
			try {
				return await decrypt(statusStore, address, message, options)
			} catch (error) {
				if (!isSignalError(error, 'MISSING_PRE_KEY')) throw error
				const [chat, status] = await Promise.all([store.loadSession(id), statusStore.loadSession(id)])
				const handshakeBaseKey = preKeyMessageBaseKey(ciphertext)
				if (status || !handshakeBaseKey) throw error
				const current = currentBaseKey(chat)
				if (current && sameBytes(current, handshakeBaseKey)) {
					options.logger.debug({ address: id }, 'decrypting status handshake with the matching chat session')
					return decrypt(store, address, message, options)
				}

				const plaintext = await decryptArchivedStatus(store, address, ciphertext, chat, options, error)
				options.logger.debug({ address: id }, 'decrypted status handshake with its archived chat session')
				return plaintext
			}
		}
	)
}

/** Status publications use their own pairwise ratchet with a peer, stored beside the chat row. */
const statusSessionId = (id: string) => `${id}_status`

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, i) => byte === b[i])

/** Rows may carry a public key with or without its leading 0x05 type byte. */
const withoutKeyType = (key: Uint8Array) => (key.length === 33 && key[0] === 5 ? key.subarray(1) : key)

/**
 * Decrypt a delayed status with the archived chat session its handshake opened. libsignal reopens the session it
 * decrypts with; here only that entry moves on and stays closed, so the current chat session is left alone.
 * Throws `missingPreKey`, the error of the first attempt, when no archived session fits.
 */
async function decryptArchivedStatus(
	store: SignalStore,
	address: SignalAddress,
	ciphertext: Uint8Array,
	row: StoredSession | null | undefined,
	options: SignalOptions,
	missingPreKey: unknown
) {
	const id = addressToString(address)
	const { baseKey, identityKey } = proto.PreKeySignalMessage.decode(ciphertext.subarray(1))
	const identity = await store.loadIdentity(id)
	// the handshake must come from the identity we trust now, not the one the session was archived under
	if (!isLegacySessionRecord(row) || !baseKey || !identityKey || !identity || !sameBytes(identity, identityKey)) {
		throw missingPreKey
	}

	const entryId = Buffer.from(baseKey).toString('base64')
	const trustedIdentity = Buffer.from(identity).toString('base64')
	/** When the entry was closed (-1 while open), or undefined when it is not the session of this handshake */
	const closedAt = (record: LegacySessionRecord) => {
		const info: { baseKey?: string; closed?: number; remoteIdentityKey?: string } | undefined =
			record._sessions?.[entryId]?.indexInfo
		return info?.baseKey === entryId && info.remoteIdentityKey === trustedIdentity ? info.closed : undefined
	}

	const closed = closedAt(row)
	if (closed === undefined || !(closed >= 0)) {
		throw missingPreKey
	}

	// Delegate all reads and locking to the chat store. Only the archive write differs.
	const archivedStore = Object.create(store) as SignalStore
	archivedStore.commit = async ({ sessions, preKeys }) => {
		const session = sessions?.[id]
		// anything but this entry reopened means the core opened a session of its own: write nothing
		if (preKeys || !isLegacySessionRecord(session) || closedAt(session) !== -1) {
			throw missingPreKey
		}

		const entry = session._sessions![entryId]!
		const { skippedMessageKeyLimit = row.skippedMessageKeyLimit } = session
		await store.commit({
			sessions: {
				[id]: {
					...row,
					...(skippedMessageKeyLimit === undefined ? {} : { skippedMessageKeyLimit }),
					_sessions: { ...row._sessions, [entryId]: { ...entry, indexInfo: { ...entry.indexInfo, closed } } }
				}
			}
		})
	}

	return decrypt(archivedStore, address, { type: 'pkmsg', ciphertext }, options)
}

/** The base key of the session a chat row would decrypt with, or undefined when it has none. */
function currentBaseKey(row: unknown): Uint8Array | undefined {
	try {
		if (isLegacySessionRecord(row)) {
			const open = Object.values(row._sessions ?? {}).find(entry => entry?.indexInfo?.closed === -1)
			const baseKey = open?.indexInfo?.baseKey
			return baseKey ? withoutKeyType(Buffer.from(baseKey, 'base64')) : undefined
		}

		if (row instanceof Uint8Array) {
			const baseKey = proto.RecordStructure.decode(row).currentSession?.aliceBaseKey
			return baseKey?.length ? withoutKeyType(baseKey) : undefined
		}
	} catch {
		// An unreadable row cannot be matched; the original decryption error stands.
	}

	return undefined
}

/** The base key a PreKeySignalMessage was built on, or undefined when it cannot be read. */
function preKeyMessageBaseKey(ciphertext: Uint8Array): Uint8Array | undefined {
	try {
		const baseKey = proto.PreKeySignalMessage.decode(ciphertext.subarray(1)).baseKey
		return baseKey?.length ? withoutKeyType(baseKey) : undefined
	} catch {
		return undefined
	}
}

/** The stored session row for an address, looked up under its LID once one is known. */
function sessionRowLoader({ keys }: SignalAuthState, lidMapping: LIDMappingStore) {
	return async (id: string, statusSession = false): Promise<StoredSession | undefined> => {
		const resolved = await resolveSignalAddressId(id, lidMapping)
		const wireJid = statusSession ? statusSessionId(resolved) : resolved
		const { [wireJid]: row } = await keys.get('session', [wireJid])
		return row
	}
}

/** A 6.x row as the core's native bytes, or `null` when it has no open session. Throws when the core can't read it. */
function importOpenLegacyRow(row: LegacySessionRecord, creds: SignalAuthState['creds']): Uint8Array | null {
	if (!hasOpenLegacySession(row)) return null

	return importLegacySessionRecordV1(
		toTypedRecord(row),
		{ identityKey: generateSignalPubKey(creds.signedIdentityKey.public), registrationId: creds.registrationId },
		legacySkippedKeyLimit(row)
	)
}
