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
	type RecordType,
	senderKeyId,
	type SignalAddress,
	type SignalOptions,
	type SignalStore,
	type SignalWrites,
	type StoredSession
} from 'libsignal'
import {
	entryRegistrationId,
	hasOpenLegacySession,
	hasOpenSession,
	isLegacySessionRecord,
	type LegacySessionEntry,
	type LegacySessionRecord,
	legacySkippedKeyLimit,
	pickOpenLegacySession,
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
import { LockWaitError } from '../Utils/lock-manager'
import type { ILogger } from '../Utils/logger'
import { isHostedLidUser, isHostedPnUser, isLidUser, isPnUser, jidDecode, jidEncode, WAJIDDomains } from '../WABinary'
import { LID_MAPPING_LOCK, LIDMappingStore, OpenMoveError, type SessionMoveTarget } from './lid-mapping'

/** The parts of an address id that is a phone number's, which can have a LID. */
function parsePnAddressId(id: string) {
	if (!id.includes('.')) return

	const [deviceId, device] = id.split('.')
	const [user, domainType_] = deviceId!.split('_')
	const domainType = parseInt(domainType_ || '0')

	if (domainType === WAJIDDomains.LID || domainType === WAJIDDomains.HOSTED_LID) return
	return { user: user!, device: device!, domainType }
}

/** The LID address of a phone number's device. */
const lidAddressId = (lidUser: string, { device, domainType }: { device: string; domainType: number }) =>
	addressId(jidEncode(lidUser, domainType === WAJIDDomains.HOSTED ? 'hosted.lid' : 'lid', Number(device)))

/**
 * Resolve before locking so PN and LID operations lock the same storage row. The session can move while the lock is
 * awaited, so whoever changes it has to check `isCurrentAddressId` with the lock held.
 * `onLookupError` gets the error when the LID of a phone number without a saved pair can't be looked up. The phone
 * number is used then, which is where a contact without a pair has its session.
 */
async function resolveSignalAddressId(
	id: string,
	lidMapping: LIDMappingStore,
	onLookupError?: (error: unknown) => void
): Promise<string> {
	const pn = parsePnAddressId(id)
	if (!pn) return id

	const { user, device, domainType } = pn
	const knownLidUser = await lidMapping.getKnownLIDUser(user)
	if (knownLidUser) return lidAddressId(knownLidUser, pn)

	const pnJid = `${user}${device !== '0' ? `:${device}` : ''}@${domainType === WAJIDDomains.HOSTED ? 'hosted' : 's.whatsapp.net'}`
	try {
		const lidForPN = await lidMapping.getLIDForPN(pnJid)
		return lidForPN ? addressId(lidForPN) : id
	} catch (error) {
		if (!onLookupError) throw error
		onLookupError(error)
		return id
	}
}

/**
 * Whether `resolved` is still where the session of `id` is. Asks no store, so it can be used under a lock. `undone` is
 * what `undone` of the mapping store was before `id` was resolved: a LID it gave may have been taken back since. The
 * phone number itself can't be, so an operation there doesn't start over because of other contacts.
 */
function isCurrentAddressId(id: string, resolved: string, lidMapping: LIDMappingStore, undone: number): boolean {
	const pn = parsePnAddressId(id)
	const lidUser = pn && lidMapping.peekLIDUser(pn.user)
	if (lidUser) return lidAddressId(lidUser, pn) === resolved
	return resolved === id || lidMapping.undone === undone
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

/** A 6.x row as the core's native bytes. Throws when the core can't read it. */
const importLegacyRow = (row: LegacySessionRecord, creds: SignalAuthState['creds']): Uint8Array =>
	importLegacySessionRecordV1(
		toTypedRecord(row),
		{ identityKey: generateSignalPubKey(creds.signedIdentityKey.public), registrationId: creds.registrationId },
		legacySkippedKeyLimit(row)
	)

/** How many contacts with sessions are moved before other work gets a turn. */
const MOVES_PER_TURN = 10

/** After this many tries the sessions of a contact count as damaged, and its LID is used without them. */
const MAX_FAILED_READS = 3

/** Tries closer together count as one, as the store may only have been down for a moment. */
const FAILED_READ_INTERVAL_MS = 30_000

/** After this many failed reads in a row the store counts as down, and a move doesn't look at the other contacts. */
const MAX_FAILED_READS_IN_A_ROW = 40

type MigrationCount = { migrated: number; skipped: number; total: number }

/** Where one ratchet of one device is, and where it goes. */
type MigrationRoute = {
	plain: string
	hosted?: string
	target: string
	/** the LID address, which `target` is a row of */
	address: string
	device: string
}

function migrationRoutes(pnUser: string, lidUser: string, devices: Iterable<string>): MigrationRoute[] {
	const routes: MigrationRoute[] = []
	for (const device of devices) {
		const id = Number(device)
		if (!Number.isInteger(id) || id < 0 || id > 0xffff_ffff) continue

		const plain = `${pnUser}.${device}`
		// The entry JID's domain says nothing about the other devices in the batch.
		const address = addressId(jidEncode(lidUser, id === 99 ? 'hosted.lid' : 'lid', id))
		// Device 99 historically used both a plain PN row and a hosted PN row.
		const hosted = id === 99 ? `${pnUser}_${WAJIDDomains.HOSTED}.${device}` : undefined
		// The status ratchet is a separate row and moves with its chat row.
		for (const row of [(rowId: string) => rowId, statusSessionId]) {
			routes.push({
				plain: row(plain),
				hosted: hosted ? row(hosted) : undefined,
				target: row(address),
				address,
				device
			})
		}
	}

	return routes
}

/** Where the chat session of a phone number's device can be. */
const pnSessionIds = (pnUser: string, device: number) =>
	device === 99 ? [`${pnUser}.99`, `${pnUser}_${WAJIDDomains.HOSTED}.99`] : [`${pnUser}.${device}`]

type SessionRow = SignalDataTypeMap['session']

/**
 * What to write to move the sessions. With `keepsLive`, a session whose LID has a live one stays where it is. Others
 * can use the live one until the caller's transaction is saved, and that save would put an older copy back.
 */
function planMigration(
	routes: MigrationRoute[],
	sessions: { [id: string]: SessionRow },
	creds: SignalAuthState['creds'],
	logger: ILogger,
	keepsLive: boolean
): {
	/** whether a session stays at the phone number for that reason */
	isPartial: boolean
	updates: NonNullable<SignalDataSet['session']>
	identities: NonNullable<SignalDataSet['identity-key']>
	count: MigrationCount
} {
	const updates: NonNullable<SignalDataSet['session']> = {}
	const movedTo = new Set<string>()
	// Counted per device, so a chat and a status row of one device count once.
	const seenDevices = new Set<string>()
	const migratedDevices = new Set<string>()
	let isPartial = false

	for (const { plain, hosted, target, address, device } of routes) {
		const plainSession = sessions[plain]
		const hostedSession = hosted ? sessions[hosted] : undefined
		if (!plainSession && !hostedSession) continue
		seenDevices.add(device)

		// A live hosted PN takes precedence over its plain alias.
		const source = hosted && hasOpenSession(hostedSession) ? hosted : plain
		const session = sessions[source]
		if (!session || (source === plain && !hasOpenSession(session))) continue

		const current = sessions[target]
		// a message can open a closed one meanwhile, and it goes on from there
		if (keepsLive && current && !hasOpenSession(current) && isReadable(current, creds)) {
			isPartial = true
			continue
		}

		// A live LID takes precedence, and keeps the other session to open what is still on its way.
		if (hasOpenSession(current)) {
			if (keepsLive && isReadable(current!, creds)) {
				isPartial = true
				continue
			}

			const merged = mergeSessions(current!, session, creds, logger)
			if (merged) {
				updates[target] = merged
				updates[source] = null
				movedTo.add(address)
			}

			// a row the core can't read counts as none
			if (merged || isReadable(current!, creds) || !isReadable(session, creds)) continue
		}

		// closed sessions at the LID can still open messages too
		updates[target] =
			(current && mergeSessions(session, current, creds, logger)) ??
			(isLegacySessionRecord(session) ? session : projectSessionForMigration(session, logger))
		updates[source] = null
		movedTo.add(address)
		migratedDevices.add(device)
	}

	// The identity key goes with the session. Without it, a new key of the contact would pass for the first one, and
	// one that an older session left at the LID would make the moved session look like the changed one.
	const identities: NonNullable<SignalDataSet['identity-key']> = {}
	for (const address of movedTo) {
		const [chat, status] = [address, statusSessionId(address)].map(id =>
			openSessionIdentity(id in updates ? updates[id] : sessions[id])
		)
		const identity = chat ?? status
		if (!identity) continue
		identities[address] = identity
		// as when the contact changes its key: the chat and status sessions share one
		if (chat && status && !sameBytes(chat, status)) updates[statusSessionId(address)] = null
	}

	const total = seenDevices.size
	const migrated = migratedDevices.size
	return { isPartial, updates, identities, count: { migrated, skipped: total - migrated, total } }
}

/** Whether the core reads the row. It treats a 6.x row that it can't read as absent. */
function isReadable(row: SessionRow, creds: SignalAuthState['creds']): boolean {
	if (!isLegacySessionRecord(row)) return true
	try {
		importLegacyRow(row, creds)
		return true
	} catch {
		return false
	}
}

/** The parts of a 6.x session that tell who it is with and how far it is. */
type RatchetEntry = {
	currentRatchet?: { ephemeralKeyPair?: { pubKey?: string }; lastRemoteEphemeralKey?: string }
	indexInfo?: { closed?: number; remoteIdentityKey?: string }
	_chains?: { [key: string]: { chainKey?: { counter?: number }; messageKeys?: object } | undefined }
}

/** The identity key of the contact, as the identity rows hold it. */
function entryIdentity(entry: LegacySessionEntry | undefined): Uint8Array | undefined {
	const key = (entry as RatchetEntry | undefined)?.indexInfo?.remoteIdentityKey
	// a damaged row can hold anything here
	if (typeof key !== 'string') return
	const bytes = withoutKeyType(Buffer.from(key, 'base64'))
	return bytes.length === 32 ? generateSignalPubKey(bytes) : undefined
}

/** The identity key a row would send to. */
function openSessionIdentity(row: SessionRow | null | undefined): Uint8Array | undefined {
	if (!row) return
	if (isLegacySessionRecord(row)) return entryIdentity(pickOpenLegacySession(row))

	try {
		const key = proto.RecordStructure.decode(row).currentSession?.remoteIdentityPublic
		return key?.length ? generateSignalPubKey(withoutKeyType(key)) : undefined
	} catch {
		return undefined
	}
}

/**
 * Whether `one` was used after `other`, when both are copies of one session. A store that is stopped in the middle of a move,
 * or fails after saving a part of it, can leave two. Going on with the older one would use its counters again.
 */
function isAhead(one: LegacySessionEntry, other: LegacySessionEntry): boolean {
	const [a, b] = [one, other] as [RatchetEntry, RatchetEntry]
	const remote = (entry: RatchetEntry) => entry.currentRatchet?.lastRemoteEphemeralKey ?? ''
	if (remote(a) !== remote(b)) return !b._chains?.[remote(a)]

	const counter = (entry: RatchetEntry, key: string) => entry._chains?.[key]?.chainKey?.counter ?? -1
	const sent = (entry: RatchetEntry) => counter(entry, entry.currentRatchet?.ephemeralKeyPair?.pubKey ?? '')
	if (sent(a) !== sent(b)) return sent(a) > sent(b)
	const received = (entry: RatchetEntry) => counter(entry, remote(entry))
	if (received(a) !== received(b)) return received(a) > received(b)

	// a late message took its key since; with the other copy it could be opened again
	const keysLeft = (entry: RatchetEntry) =>
		Object.values(entry._chains ?? {}).reduce((sum, chain) => sum + Object.keys(chain?.messageKeys ?? {}).length, 0)
	return keysLeft(a) < keysLeft(b)
}

/**
 * `row` with the sessions of `other` as closed ones, as if `row`'s session had replaced them. Undefined when they are
 * not with the same identity key, as that isn't the contact `row` belongs to, or when the result can't be read: `row`
 * works, and must not stop doing so.
 */
function mergeSessions(
	row: SessionRow,
	other: SessionRow,
	creds: SignalAuthState['creds'],
	logger: ILogger
): SessionRow | undefined {
	const [kept, added] = [row, other].map((session): unknown =>
		isLegacySessionRecord(session) ? session : projectSessionForMigration(session, logger)
	)
	if (!isLegacySessionRecord(kept) || !isLegacySessionRecord(added)) return

	const identity = entryIdentity(pickOpenLegacySession(kept))
	if (!identity) return

	const sessions = { ...kept._sessions }
	let found = false
	for (const [baseKey, entry] of Object.entries(added._sessions ?? {})) {
		const entryKey = entryIdentity(entry)
		if (!entry || !entryKey || !sameBytes(entryKey, identity)) continue

		found = true
		const copy = sessions[baseKey]
		if (copy && !isAhead(entry, copy)) continue

		const ownClosed = entry.indexInfo?.closed
		const closed = copy ? copy.indexInfo?.closed : ownClosed === undefined || ownClosed < 0 ? Date.now() : ownClosed
		sessions[baseKey] = {
			...entry,
			registrationId: entryRegistrationId(entry, added),
			indexInfo: { ...entry.indexInfo, closed }
		}
	}

	if (!found) return
	const limits = [kept, added].flatMap(record => legacySkippedKeyLimit(record) ?? [])
	const merged: LegacySessionRecord = {
		...kept,
		_sessions: sessions,
		...(limits.length ? { skippedMessageKeyLimit: Math.max(...limits) } : {})
	}
	try {
		importLegacyRow(merged, creds)
	} catch (err) {
		logger.warn({ err }, 'leaving old sessions of a contact out, as they cannot be read')
		return
	}

	return merged as unknown as SessionRow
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
		onMappingUpdate,
		async (targets, savePairs) => (await moveSessions(targets, savePairs)).failed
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
	// Bound delegate so repository methods can pre-resolve before acquiring locks.
	const resolveLIDSignalAddress = (id: string, onLookupError?: (error: unknown) => void) =>
		resolveSignalAddressId(id, lidMapping, onLookupError)

	// Baileys' `addTransactionCapability` returns a store with `transactWith`
	// implemented; narrow to the record-transaction variant so the internal
	// call sites don't have to null-check the (publicly optional) method.
	const parsedKeys = auth.keys as SignalKeyStoreWithRecordTransaction

	/** The devices of phone numbers with a session: those written here, and all once the store has listed them. */
	const pnDevices = new Map<string, Set<string>>()
	const notePnDevice = (sessionId: string) => {
		// also the rows of hosted devices and of the status ratchet, which can be all there is of a device
		const match = /^(\d+)(?:_128)?\.(\d+)(?:_status)?$/.exec(sessionId)
		if (!match) return
		const [, pnUser, device] = match
		const devices = pnDevices.get(pnUser!)
		if (devices) devices.add(device!)
		else pnDevices.set(pnUser!, new Set([device!]))
	}

	// 6.x never wrote `device-list`, so for its contacts the session ids are
	// the only record of which devices we talk to. Listed once, on the first
	// migration that needs it, from stores that can list ids.
	let isListed = false
	// Only kept while it runs: a promise can hold on to the transaction it was made in.
	let listing: Promise<void> | undefined
	const devicesFromSessionIds = async (user: string): Promise<ReadonlySet<string> | undefined> => {
		const listIds = auth.keys.listIds?.bind(auth.keys)
		if (!listIds) return
		if (!isListed) {
			listing ??= (async () => {
				try {
					for await (const id of listIds('session')) notePnDevice(id)
					isListed = true
				} finally {
					listing = undefined
				}
			})()
			await listing
		}

		return pnDevices.get(user)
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

	const sharedStore = signalStore(auth, parsedKeys, readableRows, notePnDevice)
	const store = scopedSignalStore(sharedStore, 'default')
	const statusStore = scopedSignalStore(sharedStore, 'status')
	const options: SignalOptions = { logger }

	/**
	 * Runs `work` on the addresses the session rows live under, with their rows locked: a PN address resolves to its
	 * LID once a mapping exists, so PN and LID operations share one row and lock. When a session moved to its LID
	 * while the lock was awaited, the new address is locked instead.
	 */
	const withWireAddresses = async <T>(
		jids: readonly string[],
		work: (addresses: SignalAddress[]) => Promise<T>,
		onLookupError?: (error: unknown) => void,
		/** a deletion doesn't touch the identity key, and must not wait for it while an app holds the session */
		types: readonly ('session' | 'identity')[] = ['session', 'identity']
	): Promise<T> => {
		const ids = jids.map(addressId)
		const inUse = ids.flatMap(id => parsePnAddressId(id) ?? [])
		for (const pn of inUse) devicesInUse.add(pn)
		try {
			return await runAtWireAddresses(ids, work, onLookupError, types)
		} finally {
			for (const pn of inUse) devicesInUse.delete(pn)
		}
	}

	const runAtWireAddresses = async <T>(
		ids: readonly string[],
		work: (addresses: SignalAddress[]) => Promise<T>,
		onLookupError: ((error: unknown) => void) | undefined,
		types: readonly ('session' | 'identity')[]
	): Promise<T> => {
		for (;;) {
			const undone = lidMapping.undone
			const resolved: string[] = []
			for (const id of ids) resolved.push(await resolveLIDSignalAddress(id, onLookupError))

			const addresses = resolved.map(parseAddress)
			// a LID address never moves, so the operation's own lock is enough
			if (!ids.some(parsePnAddressId)) return work(addresses)

			const locked = await store.transaction!(
				resolved.flatMap(id => types.map(type => ({ type, id }))),
				async () =>
					ids.every((id, i) => isCurrentAddressId(id, resolved[i]!, lidMapping, undone))
						? { result: await work(addresses) }
						: undefined
			)
			if (locked) return locked.result
		}
	}

	const withWireAddress = <T>(
		jid: string,
		work: (address: SignalAddress) => Promise<T>,
		onLookupError?: (error: unknown) => void
	): Promise<T> => withWireAddresses([jid], ([address]) => work(address!), onLookupError)

	/**
	 * A sender may mark a status as status-scoped yet build it on the chat session it
	 * already has with us. Its one-time pre-key was consumed when that chat session
	 * began, so the absent status row cannot open it. Only that case is redirected:
	 * no status session yet, and a handshake matching a retained chat session.
	 */
	const decryptStatusHandshake = async (address: SignalAddress, ciphertext: Uint8Array) => {
		const id = addressToString(address)
		const message = { type: 'pkmsg' as const, ciphertext }
		return statusStore.transaction!(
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
						logger.debug({ address: id }, 'decrypting status handshake with the matching chat session')
						return decrypt(store, address, message, options)
					}

					const plaintext = await decryptArchivedStatus(store, address, ciphertext, chat, options, error)
					logger.debug({ address: id }, 'decrypted status handshake with its archived chat session')
					return plaintext
				}
			}
		)
	}

	/** The devices of moves that failed. A part of one may be saved, so the next move has to look at all of them. */
	const unfinishedMoves = new Map<string, { lidUser: string; devices: Set<string> }>()
	/** The notes about failed moves of these users. Each failure makes a new one. */
	const failuresOf = (users: ReadonlySet<string | undefined>) =>
		[...unfinishedMoves].flatMap(([pnUser, note]) => (users.has(pnUser) || users.has(note.lidUser) ? [note] : []))

	/** The devices of a phone number whose session may be written right now, one entry for each operation. */
	const devicesInUse = new Set<{ user: string; device: string }>()

	/** Whether a move that only covers `devices` could leave a session behind. */
	const missesDevice = (pnUser: string, devices: ReadonlySet<string>) => {
		for (const { user, device } of devicesInUse) if (user === pnUser && !devices.has(device)) return true
		return [...(pnDevices.get(pnUser) ?? [])].some(device => !devices.has(device))
	}

	/** How often in a row a record of a contact could not be read for a move, and when that last counted. */
	const failedReads = new Map<string, { count: number; at: number }>()

	/** Counts a failed read, and says whether the record counts as damaged by now. */
	const isDamaged = (type: 'device-list' | 'session', pnUser: string) => {
		const key = `${type}/${pnUser}`
		const { count, at } = failedReads.get(key) ?? { count: 0, at: -Infinity }
		const now = performance.now()
		const failures = now - at < FAILED_READ_INTERVAL_MS ? count : count + 1
		if (failures > count) failedReads.set(key, { count: failures, at: now })
		return failures >= MAX_FAILED_READS
	}

	/** Whether the store can read device lists at all. A list that nobody has saved is read like any other. */
	const readsDeviceLists = async () => {
		try {
			await parsedKeys.get('device-list', ['0'])
			return true
		} catch {
			return false
		}
	}

	/** The addresses, and the ones where a move that failed may have left a copy of their session. */
	const withCopies = async (jids: string[]) => {
		const copies: string[] = []
		for (const jid of jids) {
			const { user, device } = jidDecode(jid) ?? {}
			const isPn = isPnUser(jid) || isHostedPnUser(jid)
			for (const [pnUser, { lidUser }] of unfinishedMoves) {
				if (user !== (isPn ? pnUser : lidUser)) continue
				const lid = await lidMapping.getLIDForPN(jidEncode(pnUser, 's.whatsapp.net'), { useUSync: false })
				const pn = await lidMapping.getPNForLID(jidEncode(lidUser, 'lid'))
				const [currentLid, currentPn] = [lid, pn].map(current => jidDecode(current ?? undefined)?.user)
				// The LID belongs to someone else by now
				if (currentPn && currentPn !== pnUser) continue
				// and the phone number would lead to the session at its newer LID
				if (!isPn && currentLid && currentLid !== lidUser) continue
				copies.push(
					isPn
						? jidEncode(lidUser, device === 99 ? 'hosted.lid' : 'lid', device)
						: jidEncode(pnUser, device === 99 ? 'hosted' : 's.whatsapp.net', device)
				)
			}
		}

		return [...jids, ...copies]
	}

	/**
	 * Moves the sessions of phone numbers to their LIDs in one transaction, in which `savePairs` saves the pairs. A
	 * contact whose records can't be read or moved is left out, and is in `failed` with the reason. When the save fails,
	 * all of them are.
	 */
	const moveSessions = async (
		targets: SessionMoveTarget[],
		savePairs?: (pnUsers: string[]) => Promise<void>,
		/** Shared by all parts of one call: how many reads failed in a row, and whether it waited for a stuck lock. */
		reads = { failedInARow: 0, hasWaited: false }
	): Promise<{ count: MigrationCount; failed: Map<string, unknown> }> => {
		let unreadable: 'device-list' | 'session' | undefined
		const read = async <T extends 'device-list' | 'session'>(type: T, ids: string[]) => {
			try {
				const records = await parsedKeys.get(type, ids)
				if (type === 'session') reads.failedInARow = 0
				for (const { pnUser } of targets) failedReads.delete(`${type}/${pnUser}`)
				return records
			} catch (error) {
				unreadable = type
				reads.failedInARow++
				throw error
			}
		}

		const isNested = parsedKeys.isInTransaction()
		const failed = new Map<string, unknown>()
		const devicesOf = new Map<string, { lidUser: string; devices: Set<string> }>()
		const routesOf = new Map<string, MigrationRoute[]>()
		type Move = { pnUser: string; devices: ReadonlySet<string> } & ReturnType<LIDMappingStore['noteSessionMove']>
		const moves: Move[] = []
		const end = (saved: boolean) => {
			// only once, also when a transaction of the caller ends later
			for (const move of moves.splice(0)) {
				move.end(saved)
				if (saved) {
					unfinishedMoves.delete(move.pnUser)
					const left = pnDevices.get(move.pnUser)
					for (const device of move.devices) left?.delete(device)
					if (!left?.size) pnDevices.delete(move.pnUser)
				} else {
					unfinishedMoves.set(move.pnUser, devicesOf.get(move.pnUser)!)
				}
			}
		}

		try {
			const pnUsers = targets.map(({ pnUser }) => pnUser)
			const deviceLists = await read('device-list', pnUsers).catch(async error => {
				const pnUser = pnUsers[0]!
				if (pnUsers.length > 1 || !(await readsDeviceLists()) || !isDamaged('device-list', pnUser)) throw error
				// Its sessions can still be read. The devices are taken from them, and the row stays as it is.
				logger.warn({ pnUser, err: error }, 'device list of a contact cannot be read, using its sessions')
				return {} as Record<string, string[]>
			})
			for (const { pnUser, lidUser, devices: named } of targets) {
				const listed = deviceLists[pnUser]
				// No `device-list` (a 6.x store): take the devices from the stored
				// session ids, or at least the primary device.
				// Up to 7.3.0 each login replaced our own list with just this device. Every account has
				// device 0 (the phone), so a list without it is incomplete and is filled in the same way.
				const devices = new Set(
					listed?.includes('0') ? listed : [...(listed ?? []), ...((await devicesFromSessionIds(pnUser)) ?? ['0'])]
				)
				for (const device of [
					...named,
					...(unfinishedMoves.get(pnUser)?.devices ?? []),
					// a session that was made here may be of a device that the list doesn't have
					...(pnDevices.get(pnUser) ?? [])
				]) {
					devices.add(String(device))
				}

				for (const { user, device } of devicesInUse) if (user === pnUser) devices.add(device)
				devicesOf.set(pnUser, { lidUser, devices })
				routesOf.set(pnUser, migrationRoutes(pnUser, lidUser, devices))
			}

			const routes = [...routesOf.values()].flat()
			const sessionIds = routes.flatMap(({ plain, hosted, target }) => [plain, target, ...(hosted ? [hosted] : [])])
			const records: RecordRef[] = sessionIds.map(id => ({ type: 'session', id }))
			for (const { address } of routes) records.push({ type: 'identity-key', id: address })
			for (const id of pnUsers) records.push({ type: 'device-list', id })
			// All contacts share this one, so the move never holds it while it waits for one of the others
			if (savePairs) records.push(LID_MAPPING_LOCK)

			const count = await parsedKeys.transactWith({ records, limit: reads }, async () => {
				// a move that failed while this one waited may have left something at a device that isn't locked here
				const isComplete = ([pnUser, { devices }]: [string, { devices: Set<string> }]) =>
					[...(unfinishedMoves.get(pnUser)?.devices ?? [])].every(device => devices.has(device))
				if (![...devicesOf].every(isComplete)) return

				// what a transaction of the caller reads here, it would use again later, when it is outdated
				if (isNested && targets.some(({ pnUser }) => lidMapping.hasOpenMove(pnUser))) throw new OpenMoveError()
				const sessions = await read('session', sessionIds)
				const session: NonNullable<SignalDataSet['session']> = {}
				const identities: NonNullable<SignalDataSet['identity-key']> = {}
				const total: MigrationCount = { migrated: 0, skipped: 0, total: 0 }
				let planned = 0
				const movable: string[] = []
				const partial = new Set<string>()
				for (const { pnUser, lidUser, paired } of targets) {
					try {
						if (lidMapping.hasOpenMove(pnUser)) throw new OpenMoveError()
						if (paired && lidMapping.peekLIDUser(pnUser) !== lidUser) throw new Error('the phone number has a new LID')
						const plan = planMigration(routesOf.get(pnUser)!, sessions, auth.creds, logger, isNested)
						// Nothing shows yet that the message belongs to the session at the phone number, so looking for one must not
						// cost another that may be in use.
						if (paired && routesOf.get(pnUser)!.some(({ target }) => plan.updates[target] === null)) {
							throw new Error('the chat and status sessions have different identity keys')
						}

						if (plan.isPartial) partial.add(pnUser)
						Object.assign(session, plan.updates)
						Object.assign(identities, plan.identities)
						for (const key of ['migrated', 'skipped', 'total'] as const) total[key] += plan.count[key]
						// a history sync can bring thousands
						if (plan.count.total && ++planned % MOVES_PER_TURN === 0) {
							await new Promise<void>(resolve => setImmediate(resolve))
						}

						movable.push(pnUser)
					} catch (error) {
						failed.set(pnUser, error)
					}
				}

				// A session may have been made meanwhile for a device that isn't locked here. From here to the end of the
				// notes nothing is awaited, and whoever comes after them uses the LID.
				// A transaction of the caller can't start over: it would use the sessions it has read again, although they
				// may have gone on since.
				const incomplete = new Set(movable.filter(pnUser => missesDevice(pnUser, devicesOf.get(pnUser)!.devices)))
				if (incomplete.size && !isNested) return
				for (const pnUser of movable) {
					const { lidUser, devices: all } = devicesOf.get(pnUser)!
					// what stays at the phone number still has to move with the pair
					const devices = partial.has(pnUser) || incomplete.has(pnUser) ? new Set<string>() : all
					moves.push({ pnUser, devices, ...lidMapping.noteSessionMove(pnUser, lidUser, devices, isNested) })
				}

				// inside a transaction of the caller, this one can end well and still not be saved
				parsedKeys.onTransactionEnd?.(end)
				// this can fail, and then the sessions must not be part of a transaction of the caller
				if (moves.length) await savePairs?.(moves.map(({ pnUser }) => pnUser))
				if (Object.keys(session).length) await parsedKeys.set({ session, 'identity-key': identities })
				return total
			})
			if (!count) return moveSessions(targets, savePairs, reads)
			if (parsedKeys.onTransactionEnd) for (const move of moves) move.ready()
			else end(true)
			return { count, failed }
		} catch (error) {
			end(false)
			if (error instanceof LockWaitError) {
				// an app can keep the session of one contact locked while it waits for this very move
				const { id } = error.ref
				const isOf = (route: MigrationRoute) => [route.plain, route.hosted, route.target, route.address].includes(id)
				const stuck = targets.find(({ pnUser }) => pnUser === id || routesOf.get(pnUser)?.some(isOf))
				const others = targets.filter(target => target !== stuck)
				if (stuck && others.length) {
					reads.hasWaited = true
					const moved = await moveSessions(others, savePairs, reads)
					moved.failed.set(stuck.pnUser, error)
					return moved
				}
			}

			if (unreadable === 'session' && savePairs && targets.length === 1) {
				const { pnUser } = targets[0]!
				// with the phone number nothing could be sent or received any more
				if (isDamaged('session', pnUser)) {
					logger.warn({ pnUser, err: error }, 'sessions of a contact cannot be read, starting a new one at its LID')
					try {
						await parsedKeys.transactWith({ records: [LID_MAPPING_LOCK] }, () => savePairs([pnUser]))
						return { count: { migrated: 0, skipped: 0, total: 0 }, failed }
					} catch (saveError) {
						return { count: { migrated: 0, skipped: 0, total: 0 }, failed: new Map([[pnUser, saveError]]) }
					}
				}
			}

			if (!unreadable || targets.length < 2) {
				return {
					count: { migrated: 0, skipped: 0, total: 0 },
					failed: new Map(targets.map(({ pnUser }) => [pnUser, error]))
				}
			}

			// one record that can't be read must not keep the others from moving
			const count: MigrationCount = { migrated: 0, skipped: 0, total: 0 }
			const half = targets.length >> 1
			for (const part of [targets.slice(0, half), targets.slice(half)]) {
				// Not one more read for each contact when the store is down. Two halves that fail are not enough to tell, as
				// each may only have one damaged contact.
				if (reads.failedInARow >= MAX_FAILED_READS_IN_A_ROW) {
					for (const { pnUser } of part) failed.set(pnUser, error)
					continue
				}

				const moved = await moveSessions(part, savePairs, reads)
				for (const key of ['migrated', 'skipped', 'total'] as const) count[key] += moved.count[key]
				for (const [pnUser, reason] of moved.failed) failed.set(pnUser, reason)
			}

			return { count, failed }
		}
	}

	/**
	 * Moves the sessions of a contact whose LID has none, if there still are some at the phone number. Up to 7.3.0 most
	 * pairs were saved without moving them, and another repository on the same store can still leave one behind.
	 * Nothing else looks there any more. Costs one read of the sessions, and one of the pair if it isn't in memory.
	 *
	 * @returns whether there was something to move, so that it makes sense to try again
	 */
	const moveLeftSession = async (jid: string): Promise<boolean> => {
		try {
			const { user, device = 0 } = jidDecode(jid)!
			const isLid = isLidUser(jid) || isHostedLidUser(jid)
			const pn = isLid ? await lidMapping.getPNForLID(jid) : jid
			const pnUser = jidDecode(pn ?? undefined)?.user
			if (!pn || !pnUser) return false
			const lidUser = jidDecode((await lidMapping.getLIDForPN(pn, { useUSync: false })) ?? undefined)?.user
			// without a LID, the session was already looked for at the phone number
			if (!lidUser || (isLid && lidUser !== user)) return false

			const ids = pnSessionIds(pnUser, device).flatMap(id => [id, statusSessionId(id)])
			const left = await parsedKeys.get('session', ids)
			if (!ids.some(id => left[id])) return false

			const { failed } = await moveSessions([{ pnUser, lidUser, devices: [device], paired: true }])
			for (const error of failed.values()) throw error
			logger.info({ jid }, 'found sessions left at the phone number, trying the message at the LID again')
			return true
		} catch (err) {
			logger.warn({ jid, err }, 'could not move the sessions left at the phone number')
			return false
		}
	}

	/**
	 * Deletes what is left at the phone numbers of the JIDs, or the next message would bring it back. This comes before
	 * the sessions at the LIDs are deleted: a move in between then finds nothing, and one before it is deleted there.
	 */
	const deleteAtPhoneNumbers = async (jids: string[], sessionScope?: 'default' | 'status') => {
		const lids = jids.filter(jid => isLidUser(jid) || isHostedLidUser(jid))
		const pairs = (lids.length && (await lidMapping.getPNsForLIDs(lids))) || []
		const named = jids.filter(jid => isPnUser(jid) || isHostedPnUser(jid))
		const deletions = (pns: string[]) => {
			const session: NonNullable<SignalDataSet['session']> = {}
			for (const pn of pns) {
				const { user, device = 0 } = jidDecode(pn)!
				for (const id of pnSessionIds(user, device)) {
					if (sessionScope !== 'status') session[id] = null
					if (sessionScope !== 'default') session[statusSessionId(id)] = null
				}
			}

			return session
		}

		if (!pairs.length) {
			if (named.length) await parsedKeys.set({ session: deletions(named) })
			return
		}

		const userOf = (jid: string) => jidDecode(jid)!.user
		const ids = Object.keys(deletions([...named, ...pairs.map(({ pn }) => pn)]))
		// the phone number can get another LID while this waits, so the pairs are only checked after that
		const work = async () => {
			const stored = await parsedKeys.get('lid-mapping', [
				...new Set(pairs.flatMap(({ pn, lid }) => [userOf(pn), `${userOf(lid)}_reverse`]))
			])
			const isCurrent = ({ pn, lid }: LIDMapping) => {
				const [pnUser, lidUser] = [userOf(pn), userOf(lid)]
				const known = lidMapping.peekLIDUser(pnUser)
				// A pair that an app's open transaction saves is only in memory yet. If the store has this direction of it,
				// a save may have stopped halfway, and the phone number can have another LID by now.
				if (known === lidUser && stored[`${lidUser}_reverse`] !== pnUser) return true
				return (stored[pnUser] ?? known) === lidUser
			}

			const session = deletions([...named, ...pairs.filter(isCurrent).map(({ pn }) => pn)])
			if (Object.keys(session).length) await parsedKeys.set({ session })
		}

		// a transaction of the caller lets go of these locks before it saves, so they would only add an order to wait in
		if (parsedKeys.isInTransaction()) return work()
		await parsedKeys.transactWith({ records: ids.map(id => ({ type: 'session', id })) }, work)
	}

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

			const attempt = () =>
				withWireAddress(
					jid,
					address =>
						sessionScope === 'status' && type === 'pkmsg'
							? decryptStatusHandshake(address, ciphertext)
							: decrypt(sessionScope === 'status' ? statusStore : store, address, { type, ciphertext }, options),
					err => logger.warn({ err }, 'could not look up a LID, opening the message at the phone number')
				)
			try {
				return await attempt()
			} catch (error) {
				if (type === 'msg' && isSignalError(error, 'NO_SESSION') && (await moveLeftSession(jid))) {
					try {
						return await attempt()
					} catch {
						// the caller gets the error it would have got without the move
					}
				}

				throw normalizeDecryptError(error)
			}
		},

		async encryptMessage({ jid, data }) {
			const { type, ciphertext } = await withWireAddress(jid, address => encrypt(store, address, data, options))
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

		async injectE2ESession({ jid, session }) {
			logger.trace({ jid }, 'injecting E2EE session')
			await withWireAddress(jid, address =>
				processPreKeyBundle(
					store,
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
			} catch (error) {
				return { exists: false, reason: 'validation error' }
			}
		},

		async deleteSession(jids: string[], sessionScope?: 'default' | 'status') {
			if (!jids.length) return
			if (sessionScope !== undefined && sessionScope !== 'default' && sessionScope !== 'status') {
				throw new Error('Unsupported session deletion scope')
			}

			await deleteAtPhoneNumbers(jids, sessionScope)
			const deleted = new Set<string>()
			// again if a move failed while this waited
			const users = new Set(jids.map(jid => jidDecode(jid)?.user))
			for (;;) {
				// before the addresses are looked up, or a failure in between would go unnoticed
				const before = new Set(failuresOf(users))
				const left = (await withCopies(jids)).filter(jid => !deleted.has(jid))
				if (!left.length) break
				const work = async (addresses: SignalAddress[]) => {
					// Without a scope both ratchets go: callers reset a device, not one channel.
					if (sessionScope !== 'status') await deleteSignalSessions(store, addresses)
					if (sessionScope !== 'default') await deleteSignalSessions(statusStore, addresses)
				}

				await withWireAddresses(left, work, undefined, ['session'])
				for (const jid of left) deleted.add(jid)
				// it may have put a copy back where the session was deleted already
				if (failuresOf(users).some(note => !before.has(note))) deleted.clear()
			}
		},

		close() {
			lidMapping.close()
			unfinishedMoves.clear()
			failedReads.clear()
			pnDevices.clear()
			isListed = false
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

		async migrateSession(fromJid: string, toJid: string): Promise<MigrationCount> {
			if (!fromJid || (!isLidUser(toJid) && !isHostedLidUser(toJid))) return { migrated: 0, skipped: 0, total: 0 }
			if (!isPnUser(fromJid) && !isHostedPnUser(fromJid)) return { migrated: 0, skipped: 0, total: 1 }

			const pn = jidDecode(fromJid)!
			const lid = jidDecode(toJid)!
			const { count, failed } = await moveSessions([{ pnUser: pn.user, lidUser: lid.user, devices: [pn.device ?? 0] }])
			for (const error of failed.values()) throw error
			return count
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
 * libsignal's store over the Baileys key store. Ids arrive already resolved to
 * their wire address, and every write of one operation lands in a single
 * `set` inside the operation's transaction.
 */
function signalStore(
	{ creds }: SignalAuthState,
	keys: SignalKeyStoreWithRecordTransaction,
	/** Collects the 6.x rows written here: the core made them, so it can read them. */
	readableRows: WeakSet<object>,
	/** Told the id of each session written here. */
	onSession: (id: string) => void
): SignalStore {
	return {
		getLocalIdentity: () => ({
			identityKeyPair: { public: creds.signedIdentityKey.public, private: creds.signedIdentityKey.private },
			registrationId: creds.registrationId
		}),
		loadSession: async id => {
			const { [id]: stored } = await keys.get('session', [id])
			return stored
		},
		loadIdentity: async id => {
			const { [id]: identity } = await keys.get('identity-key', [id])
			return identity
		},
		loadPreKey: async id => {
			const { [id]: stored } = await keys.get('pre-key', [String(id)])
			return stored ? { public: stored.public, private: stored.private } : undefined
		},
		loadSignedPreKey: id => {
			const { keyId, keyPair, signature } = creds.signedPreKey
			return id === keyId ? { keyPair, signature } : undefined
		},
		loadSenderKey: async id => {
			const { [id]: key } = await keys.get('sender-key', [id])
			return key ? normalizeStoredSenderKey(key) : null
		},
		transaction: (records, work) =>
			keys.transactWith({ records: records.map(({ type, id }) => ({ type: STORE_TYPES[type], id })) }, work),
		commit: (writes: SignalWrites) => {
			const update: SignalDataSet = {}
			if (writes.sessions) {
				update.session = writes.sessions as SignalDataSet['session']
				for (const [id, row] of Object.entries(writes.sessions)) {
					if (row) onSession(id)
					if (isLegacySessionRecord(row)) readableRows.add(row)
				}
			}

			if (writes.identities) update['identity-key'] = writes.identities
			if (writes.preKeys) update['pre-key'] = writes.preKeys
			if (writes.senderKeys) update['sender-key'] = writes.senderKeys
			return keys.set(update)
		}
	}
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

	const archivedStore: SignalStore = {
		...store,
		async commit({ sessions, preKeys }) {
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

/**
 * The chat and status ratchets with one peer share its identity key. `scope`
 * selects which session row an operation reads and writes; both rows are locked
 * together, so an identity replacement seen through either scope clears the
 * other ratchet in the same commit.
 */
function scopedSignalStore(base: SignalStore, scope: 'default' | 'status'): SignalStore {
	const rowId = scope === 'status' ? statusSessionId : (id: string) => id
	const siblingId = scope === 'status' ? (id: string) => id : statusSessionId
	return {
		...base,
		loadSession: id => base.loadSession(rowId(id)),
		transaction: (records, work) =>
			base.transaction!(
				records.flatMap(record =>
					record.type === 'session'
						? [
								{ type: 'session' as const, id: record.id },
								{ type: 'session' as const, id: statusSessionId(record.id) }
							]
						: [record]
				),
				work
			),
		commit: async writes => {
			const sessions: NonNullable<SignalWrites['sessions']> = {}
			for (const [id, session] of Object.entries(writes.sessions ?? {})) {
				sessions[rowId(id)] = session
			}

			for (const [id, identity] of Object.entries(writes.identities ?? {})) {
				const previous = await base.loadIdentity(id)
				if (previous && !sameBytes(previous, identity) && !(siblingId(id) in sessions)) {
					sessions[siblingId(id)] = null
				}
			}

			return base.commit(Object.keys(sessions).length ? { ...writes, sessions } : writes)
		}
	}
}

/** The stored session row for an address, looked up under its LID once one is known. */
function sessionRowLoader({ keys }: SignalAuthState, lidMapping: LIDMappingStore) {
	const load = async (id: string, statusSession = false): Promise<StoredSession | undefined> => {
		const undone = lidMapping.undone
		const resolved = await resolveSignalAddressId(id, lidMapping)
		const wireJid = statusSession ? statusSessionId(resolved) : resolved
		const { [wireJid]: row } = await keys.get('session', [wireJid])
		// without a row, it may have moved to its LID during the read
		return row || isCurrentAddressId(id, resolved, lidMapping, undone) ? row : load(id, statusSession)
	}

	return load
}

/** A 6.x row as the core's native bytes, or `null` when it has no open session. Throws when the core can't read it. */
const importOpenLegacyRow = (row: LegacySessionRecord, creds: SignalAuthState['creds']): Uint8Array | null =>
	hasOpenLegacySession(row) ? importLegacyRow(row, creds) : null
