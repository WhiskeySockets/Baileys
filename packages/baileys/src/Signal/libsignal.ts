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
	createAddress,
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
	LidLayout,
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
import { outsideTransactions, sealedTransaction } from '../Utils/async-context'
import { generateSignalPubKey } from '../Utils/crypto'
import { MISSING_KEYS_ERROR_TEXT } from '../Utils/decode-wa-message'
import { describeError } from '../Utils/describe-error'
import {
	type InboundDecryption,
	inboundDecryptions,
	inboundMigrations,
	stopIfLeft,
	stopWhenDestroyed
} from '../Utils/inbound-decryption'
import { isNewerThan, keyRequests, seeIdentity, undatedIdentities } from '../Utils/key-requests'
import type { ILogger } from '../Utils/logger'
import { sessionMoves } from '../Utils/member-pairs'
import { bytesField, readFields, varintField } from '../Utils/proto-wire'
import {
	isHostedLidUser,
	isHostedPnUser,
	isJidGroup,
	isLidUser,
	isPnUser,
	jidDecode,
	jidEncode,
	WADeviceId,
	WAJIDDomains
} from '../WABinary'
import { findOtherIdentities, listDevice, mergeSenderKeys, sessionIdentityOf, withoutKeyType } from './lid-layout'
import { forgetLidPair, keepOnlyLidPair, LIDMappingStore } from './lid-mapping'

/** Resolve before locking so PN and LID operations lock the same storage row. */
async function resolveSignalAddressId(
	id: string,
	lidMapping: LIDMappingStore,
	options?: { useUSync?: boolean }
): Promise<string> {
	const dot = id.indexOf('.')
	if (dot === -1) return id

	const underscore = id.indexOf('_')
	const hasDomain = underscore !== -1 && underscore < dot
	const domainType = hasDomain ? parseInt(id.slice(underscore + 1, dot), 10) : 0

	if (domainType === WAJIDDomains.LID || domainType === WAJIDDomains.HOSTED_LID) return id

	const user = hasDomain ? id.slice(0, underscore) : id.slice(0, dot)
	const device = id.slice(dot + 1)
	const pnJid = `${user}${device !== '0' ? `:${device}` : ''}@${domainType === WAJIDDomains.HOSTED ? 'hosted' : 's.whatsapp.net'}`
	const lidForPN = await lidMapping.getLIDForPN(pnJid, options)
	if (lidForPN) {
		return addressId(lidForPN)
	}

	return id
}

/** Fewer rows than this aren't worth another call to the key store. */
const MIN_SESSIONS_PER_READ = 1_000

/**
 * How often to look again when another account replaces the LID of a contact meanwhile. Two that want different ones
 * could go on forever.
 */
const MAX_ROUNDS = 10

const changingLidError = () => new Error('Other accounts keep changing the LID of this contact in the database')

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

type SessionLookup = 'validateSession' | 'getSessionInfo'

/** Found by the function each goes with, so an app that replaces one, or makes its own repository, is still asked. */
const checkedLookups = new WeakMap<object, (jid: string, checkConnection: () => void) => Promise<unknown>>()

/**
 * Looks up a session with a function of the repository. A store with `lidLayout` can move the session to the LID then.
 * If `checkConnection` throws before that is saved, nothing moves, and this throws the same error.
 */
export const lookUpSession = <T extends SessionLookup>(
	repository: Pick<SignalRepositoryWithLIDStore, SessionLookup>,
	lookup: T,
	jid: string,
	checkConnection: () => void
) => {
	const lookUp = checkedLookups.get(repository[lookup])
	return (lookUp ? lookUp(jid, checkConnection) : repository[lookup](jid)) as ReturnType<
		SignalRepositoryWithLIDStore[T]
	>
}

type SessionWriteListener = (id: string) => void

const sessionWriteHooks = new WeakMap<object, { fn?: SessionWriteListener }>()

/** Notifies a socket when a session is saved under a phone number. */
export const onSessionWrite = (repository: object, listener: SessionWriteListener): boolean => {
	const hook = sessionWriteHooks.get(repository)
	if (!hook) return false
	hook.fn = listener
	return true
}

const isLidSessionId = (id: string) => {
	const dot = id.indexOf('.')
	return dot > 0 && (id.endsWith('_1', dot) || id.endsWith('_129', dot))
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
	if (auth.keys.lidLayout) {
		return makeLidLayoutRepository(auth, logger, lidMapping, auth.keys.lidLayout)
	}

	return makeStandardRepository(auth, logger, lidMapping)
}

function isReadableOpenRow(
	row: LegacySessionRecord,
	readableRows: WeakSet<object>,
	creds: SignalAuthState['creds']
): boolean {
	try {
		if (readableRows.has(row)) return hasOpenLegacySession(row)
		if (!importOpenLegacyRow(row, creds)) return false
	} catch {
		return false
	}

	readableRows.add(row)
	return true
}

/** whether a stored row holds a session that can send; throws when it can't be read */
function checkSessionRow(
	row: StoredSession | null | undefined,
	readableRows: WeakSet<object>,
	creds: SignalAuthState['creds']
): { exists: boolean; reason?: string } {
	if (!row) {
		return { exists: false, reason: 'no session' }
	}

	if (isLegacySessionRecord(row)) {
		if (!isReadableOpenRow(row, readableRows, creds)) {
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

function hasUsableSessionRow(
	row: StoredSession | null | undefined,
	readableRows: WeakSet<object>,
	creds: SignalAuthState['creds']
) {
	try {
		return checkSessionRow(row, readableRows, creds).exists
	} catch {
		return false
	}
}

/**
 * A sender may mark a status as status-scoped yet build it on the chat session it
 * already has with us. Its one-time pre-key was consumed when that chat session
 * began, so the absent status row cannot open it. Only that case is redirected:
 * no status session yet, and a handshake matching a retained chat session.
 */
async function decryptStatusHandshake(
	address: SignalAddress,
	ciphertext: Uint8Array,
	{ store, statusStore }: { store: SignalStore; statusStore: SignalStore },
	options: SignalOptions,
	logger: ILogger
) {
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

/** the chat and the status sessions of one store */
const makeScopedStores = (base: SignalStore) => ({
	store: scopedSignalStore(base, 'default'),
	statusStore: scopedSignalStore(base, 'status')
})

/** The group and the key in a message that brings a sender key. Throws if it isn't valid. */
function readDistribution({
	item
}: Parameters<SignalRepositoryWithLIDStore['processSenderKeyDistributionMessage']>[0]) {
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

	return { groupId, distribution }
}

type ScopedStores = ReturnType<typeof makeScopedStores>

/** Decrypts a message of the device at an address that is already resolved. */
async function decryptAt(
	address: SignalAddress,
	{ type, ciphertext, sessionScope }: Parameters<SignalRepositoryWithLIDStore['decryptMessage']>[0],
	stores: ScopedStores,
	options: SignalOptions,
	logger: ILogger
) {
	try {
		if (sessionScope === 'status' && type === 'pkmsg') {
			return await decryptStatusHandshake(address, ciphertext, stores, options, logger)
		}

		return await decrypt(
			sessionScope === 'status' ? stores.statusStore : stores.store,
			address,
			{ type, ciphertext },
			options
		)
	} catch (error) {
		throw normalizeDecryptError(error)
	}
}

async function encryptForGroup(
	keys: SignalKeyStoreWithRecordTransaction,
	store: SignalStore,
	{ group, meId, data }: Parameters<SignalRepositoryWithLIDStore['encryptGroupMessage']>[0],
	options: SignalOptions
) {
	let senderKeyReplaced = false
	const forgetHolders = async () => {
		await keys.set({ 'sender-key-memory': { [group]: null } })
		senderKeyReplaced = true
	}

	const encrypted = await groupEncrypt(store, group, jidToSignalProtocolAddress(meId), data, {
		...options,
		// Invalidate stale holders in the same transaction that saves the new sender key.
		onSenderKeyReplaced: forgetHolders,
		onSenderKeyCreated: async () => {
			if (!isJidGroup(group)) return
			const holders = await keys.get('sender-key-memory', [group])
			if (holders[group]) await forgetHolders()
		}
	})
	return senderKeyReplaced ? { ...encrypted, senderKeyReplaced } : encrypted
}

const createDistribution = (
	store: SignalStore,
	{ group, meId }: Parameters<SignalRepositoryWithLIDStore['getSenderKeyDistributionMessage']>[0],
	options: SignalOptions
) =>
	createSenderKeyDistribution(store, group, jidToSignalProtocolAddress(meId), {
		...options,
		// A retry goes to just one device. Leave replacement to the next group send.
		onSenderKeyReplaced: () => {
			throw new Error('The stored sender key is damaged')
		}
	})

/** The rows of devices under a phone number, and where each one goes under the LID. */
function sessionRoutes(pnUser: string, lidUser: string, devices: Iterable<string>) {
	const sessionIds: string[] = []
	const routes: { plain: string; hosted?: string; target: string; device: string }[] = []
	for (const device of devices) {
		const id = Number(device)
		if (!Number.isInteger(id) || id < 0 || id > 0xffff_ffff) continue

		const plain = `${pnUser}.${device}`
		// The entry JID's domain says nothing about the other devices in the batch.
		const target = addressId(jidEncode(lidUser, id === WADeviceId.COEXISTENCE ? 'hosted.lid' : 'lid', id))
		// Device 99 historically used both a plain PN row and a hosted PN row.
		const hosted = id === WADeviceId.COEXISTENCE ? `${pnUser}_${WAJIDDomains.HOSTED}.${device}` : undefined
		// The status ratchet is a separate row and moves with its chat row.
		for (const row of [(rowId: string) => rowId, statusSessionId]) {
			const route = { plain: row(plain), hosted: hosted ? row(hosted) : undefined, target: row(target), device }
			routes.push(route)
			sessionIds.push(route.plain, route.target)
			if (route.hosted) sessionIds.push(route.hosted)
		}
	}

	return { sessionIds, routes }
}

function makeStandardRepository(
	auth: SignalAuthState,
	logger: ILogger,
	lidMapping: LIDMappingStore
): SignalRepositoryWithLIDStore {
	// Baileys' `addTransactionCapability` returns a store with `transactWith`
	// implemented; narrow to the record-transaction variant so the internal
	// call sites don't have to null-check the (publicly optional) method.
	const parsedKeys = auth.keys as SignalKeyStoreWithRecordTransaction
	/**
	 * 6.x rows the core wrote or has imported once, so each is converted at most once. A row that looks open but cannot
	 * be imported has no usable session. It is tried again each time, as someone may repair it. A row the store replaced
	 * is a different object and is checked again.
	 */
	const readableRows = new WeakSet<object>()
	const options: SignalOptions = { logger }
	const onWrite: { fn?: SessionWriteListener } = {}
	const sharedStore = signalStore(auth, parsedKeys, readableRows, onWrite)
	const ordinaryStores = makeScopedStores(sharedStore)
	const { store, statusStore } = ordinaryStores

	// 6.x never wrote `device-list`, so for its contacts the session ids are
	// the only record of which devices we talk to. Built once, on the first
	// migration that needs it, from stores that can list ids.
	let legacyPnDevices: Promise<Map<string, string[]>> | undefined
	const devicesFromSessionIds = () => {
		const listIds = auth.keys.listIds?.bind(auth.keys)
		if (!listIds) return undefined
		legacyPnDevices ??= (async () => {
			const index = new Map<string, string[]>()
			for await (const id of listIds('session')) {
				const match = /^(\d+)(?:_128)?\.(\d+)(?:_status)?$/.exec(id)
				if (!match) continue
				const [, pnUser, device] = match
				const devices = index.get(pnUser!)
				if (!devices) index.set(pnUser!, [device!])
				else if (!devices.includes(device!)) devices.push(device!)
			}

			return index
		})().catch(error => {
			legacyPnDevices = undefined
			throw error
		})
		return legacyPnDevices
	}

	// Bound delegate so repository methods can pre-resolve before acquiring locks.
	const resolveLIDSignalAddress = (id: string) => resolveSignalAddressId(id, lidMapping)
	const loadRow = sessionRowLoader(auth, resolveLIDSignalAddress)
	const loadSession = async (id: string): Promise<Uint8Array | null> => {
		try {
			const row = await loadRow(id)
			return isLegacySessionRecord(row) ? importOpenLegacyRow(row, auth.creds) : (row ?? null)
		} catch {
			return null
		}
	}

	/** the default-scope store to decrypt with; a received message gets a single lightweight wrapper */
	const defaultStoreFor = (msgOptions: object) => {
		const inbound = inboundDecryptions.get(msgOptions)
		return inbound ? scopedSignalStore(stopWhenDestroyed(sharedStore, inbound), 'default') : store
	}

	/** the stores to decrypt a status message with; a received message gets its own */
	const storesFor = (msgOptions: object) => {
		const inbound = inboundDecryptions.get(msgOptions)
		return inbound ? makeScopedStores(stopWhenDestroyed(sharedStore, inbound)) : ordinaryStores
	}

	/**
	 * The address the session rows live under: a PN address resolves to its
	 * LID once a mapping exists, so PN and LID operations share one row and lock.
	 */
	const wireAddress = (jid: string): SignalAddress | Promise<SignalAddress> => {
		const { address, domainType } = jidToSignalProtocolAddressWithDomain(jid)
		if (domainType === WAJIDDomains.LID || domainType === WAJIDDomains.HOSTED_LID) {
			return createAddress(address.name, address.deviceId)
		}

		return resolveLIDSignalAddress(addressToString(address)).then(parseAddress)
	}

	const repository: SignalRepositoryWithLIDStore = {
		supportsStatusSessions: true,
		async decryptGroupMessage(message) {
			const { group, authorJid, msg } = message
			const msgStore = defaultStoreFor(message)
			try {
				return await groupDecrypt(msgStore, group, jidToSignalProtocolAddress(authorJid), msg, options)
			} catch (error) {
				throw normalizeDecryptError(error)
			}
		},

		async processSenderKeyDistributionMessage(message) {
			const { groupId, distribution } = readDistribution(message)
			return processSenderKeyDistribution(
				store,
				groupId,
				jidToSignalProtocolAddress(message.authorJid),
				distribution,
				options
			)
		},

		async decryptMessage(message) {
			const { jid, type, ciphertext, sessionScope } = message
			if (sessionScope !== undefined && sessionScope !== 'status') {
				throw new Error('Unsupported session scope')
			}

			const addrOrP = wireAddress(jid)
			const address = addrOrP instanceof Promise ? await addrOrP : addrOrP
			if (sessionScope === 'status') {
				return decryptAt(address, message, storesFor(message), options, logger)
			}

			try {
				return await decrypt(defaultStoreFor(message), address, { type, ciphertext }, options)
			} catch (error) {
				throw normalizeDecryptError(error)
			}
		},

		async encryptMessage({ jid, data }) {
			const addrOrP = wireAddress(jid)
			const address = addrOrP instanceof Promise ? await addrOrP : addrOrP
			const { type, ciphertext } = await encrypt(store, address, data, options)
			return { type, ciphertext }
		},

		async encryptGroupMessage(message) {
			return encryptForGroup(parsedKeys, store, message, options)
		},

		async getSenderKeyDistributionMessage(message) {
			return createDistribution(store, message, options)
		},

		async hasSenderKey({ group, meId }) {
			const senderName = senderKeyId(group, jidToSignalProtocolAddress(meId))
			const { [senderName]: key } = await auth.keys.get('sender-key', [senderName])
			return !!key
		},

		async getSessionInfo(jid) {
			return decodeSessionInfo(await loadSession(addressId(jid)), jid, logger)
		},

		async injectE2ESession(bundle) {
			return injectSessionAt(store, await wireAddress(bundle.jid), bundle, options, readableRows, auth.creds, logger)
		},

		jidToSignalProtocolAddress(jid) {
			return addressId(jid)
		},

		// Optimized direct access to LID mapping store
		lidMapping,

		async validateSession(jid, sessionScope) {
			try {
				const row = await loadRow(addressId(jid), sessionScope === 'status').catch(() => undefined)
				return checkSessionRow(row, readableRows, auth.creds)
			} catch {
				return { exists: false, reason: 'validation error' }
			}
		},

		async deleteSession(jids, sessionScope) {
			if (!jids.length) return
			if (sessionScope !== undefined && sessionScope !== 'default' && sessionScope !== 'status') {
				throw new Error('Unsupported session deletion scope')
			}

			// Pre-resolve each JID to its wire address so the lock and the
			// deletion target the same row the session operations use.
			const addresses: SignalAddress[] = []
			for (const jid of jids) {
				addresses.push(await wireAddress(jid))
			}

			// Without a scope both ratchets go: callers reset a device, not one channel.
			if (sessionScope !== 'status') await deleteSignalSessions(store, addresses)
			if (sessionScope !== 'default') await deleteSignalSessions(statusStore, addresses)
		},

		close() {
			lidMapping.close()
		},

		async pnsWithSession(pns, { confirmDevices = false } = {}) {
			const candidates: { pn: string; user: string; device: number; end: number }[] = []
			const users = new Set<string>()
			for (const pn of pns) {
				const { user, device = 0 } = jidDecode(pn) ?? {}
				if (!user) continue
				candidates.push({ pn, user, device, end: 0 })
				users.add(user)
			}

			// A known device need not have a session. Check every possible row
			// together, then take migration locks only for contacts with a row.
			const deviceLists = await parsedKeys.get('device-list', [...users])
			let legacy: Map<string, string[]> | undefined
			const ids: string[] = []
			const add = (id: string) => ids.push(id, statusSessionId(id))
			for (const candidate of candidates) {
				const { user, device } = candidate
				const list = deviceLists[user]
				add(`${user}.0`)
				if (device !== 0) add(`${user}.${device}`)
				if (device === WADeviceId.COEXISTENCE) add(`${user}_${WAJIDDomains.HOSTED}.99`)
				if (confirmDevices) {
					let devices = list
					if (!list?.includes('0')) {
						legacy ??= (await devicesFromSessionIds()) ?? new Map()
						const older = legacy.get(user)
						if (older) devices = list ? [...list, ...older] : older
					}

					for (const other of devices ?? []) {
						if (other === '0' || other === String(device)) continue
						add(`${user}.${other}`)
						if (+other === WADeviceId.COEXISTENCE) add(`${user}_${WAJIDDomains.HOSTED}.99`)
					}
				}

				candidate.end = ids.length
			}

			// Members with several known devices have many rows. Ask for no more at once than for the pairs of a list.
			const rowsPerRead = Math.max(2 * candidates.length, MIN_SESSIONS_PER_READ)
			const sessions = new Set<string>()
			for (let i = 0; i < ids.length; i += rowsPerRead) {
				const rows = await parsedKeys.get('session', ids.slice(i, i + rowsPerRead))
				// a store may give null for what it doesn't have
				for (const id in rows) if (rows[id]) sessions.add(id)
			}

			const found: string[] = []
			let at = 0
			for (const { pn, user, end } of candidates) {
				let hasSession = false
				for (; at < end; at++) {
					if (sessions.has(ids[at]!)) hasSession = true
				}

				if (hasSession || (!confirmDevices && deviceLists[user])) {
					found.push(pn)
				} else if (!confirmDevices) {
					legacy ??= (await devicesFromSessionIds()) ?? new Map()
					if (legacy.has(user)) found.push(pn)
				}
			}

			return found
		},

		async migrateSession(
			fromJid: string,
			toJid: string,
			inbound?: InboundDecryption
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
					: [...(userDevices ?? []), ...((await devicesFromSessionIds())?.get(pn.user) ?? ['0'])]
			)
			devices.add(String(pn.device ?? 0))
			if (lid.device) devices.add(String(lid.device))
			// The device lookup can outlive a transaction that was also saving the pair.
			if (sealedTransaction(parsedKeys)) return { migrated: 0, skipped: devices.size, total: devices.size }
			const { sessionIds, routes } = sessionRoutes(pn.user, lid.user, devices)
			const records: RecordRef[] = sessionIds.map(id => ({ type: 'session', id }))
			records.push({ type: 'device-list', id: pn.user })
			return parsedKeys.transactWith({ records }, async () => {
				const sessions = await parsedKeys.get('session', sessionIds)
				// A new socket may already have advanced the LID session while this read was pending.
				if (inbound?.isLeftToNextSocket()) {
					inbound.isStopped = true
					return { migrated: 0, skipped: 0, total: 0 }
				}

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

	inboundMigrations.add(repository.migrateSession)
	sessionWriteHooks.set(repository, onWrite)
	return repository
}

function makeLidLayoutRepository(
	auth: SignalAuthState,
	logger: ILogger,
	lidMapping: LIDMappingStore,
	layout: LidLayout
): SignalRepositoryWithLIDStore {
	// Baileys' `addTransactionCapability` returns a store with `transactWith`
	// implemented; narrow to the record-transaction variant so the internal
	// call sites don't have to null-check the (publicly optional) method.
	const parsedKeys = auth.keys as SignalKeyStoreWithRecordTransaction
	/**
	 * 6.x rows the core wrote or has imported once, so each is converted at most once. A row that looks open but cannot
	 * be imported has no usable session. It is tried again each time, as someone may repair it. A row the store replaced
	 * is a different object and is checked again.
	 */
	const readableRows = new WeakSet<object>()
	// such a store converts the core's own records itself
	const options: SignalOptions = { logger, sessionFormat: 'native', senderKeyFormat: 'native' }
	const onWrite: { fn?: SessionWriteListener } = {}
	const sharedStore = signalStore(auth, parsedKeys, readableRows, onWrite)

	/**
	 * In a transaction of someone else, everything would be saved at its end, but the locks would be free before. Then
	 * another operation could move the records in between, and what is saved last would be out of date.
	 */
	const assertOwnTransaction = () => {
		if (parsedKeys.isInTransaction()) {
			throw new Error('With this auth store, messages and sessions cannot be handled inside a key store transaction')
		}
	}

	// Bound delegate so repository methods can pre-resolve before acquiring locks.
	const resolveLIDSignalAddress = async (id: string, checkConnection?: () => void) => {
		for (let round = 0; round < MAX_ROUNDS; round++) {
			const resolved = await resolveSignalAddressId(id, lidMapping)
			if (!layout.sessions.size || (await moveToLid(layout, id, resolved, checkConnection))) return resolved
		}

		throw changingLidError()
	}

	const loadRow = sessionRowLoader(auth, resolveLIDSignalAddress)
	const loadSession = async (id: string, checkConnection?: () => void): Promise<Uint8Array | null> => {
		try {
			const row = await loadRow(id, false, checkConnection)
			return isLegacySessionRecord(row) ? importOpenLegacyRow(row, auth.creds) : (row ?? null)
		} catch {
			// a move that was stopped doesn't mean that there is no session
			checkConnection?.()
			return null
		}
	}

	const scopedStores = (base: SignalStore, checkConnection?: () => void) => ({
		...makeScopedStores(base),
		checkConnection
	})
	const ordinaryStores = scopedStores(sharedStore)
	const { store, statusStore } = ordinaryStores
	/** the default-scope store for a received message, skipping the unused status store */
	const defaultStoreFor = (msgOptions: object) => {
		const inbound = inboundDecryptions.get(msgOptions)
		if (!inbound) return ordinaryStores
		return {
			store: scopedSignalStore(stopWhenDestroyed(sharedStore, inbound), 'default'),
			checkConnection: () => stopIfLeft(inbound)
		}
	}

	/** the stores to decrypt a status message with; a received message gets its own, and a check before its records move */
	const storesFor = (msgOptions: object) => {
		const inbound = inboundDecryptions.get(msgOptions)
		return inbound ? scopedStores(stopWhenDestroyed(sharedStore, inbound), () => stopIfLeft(inbound)) : ordinaryStores
	}

	/**
	 * The address the session rows live under: a PN address resolves to its
	 * LID once a mapping exists, so PN and LID operations share one row and lock.
	 */
	const wireAddress = (jid: string, checkConnection?: () => void): SignalAddress | Promise<SignalAddress> => {
		const { address, domainType } = jidToSignalProtocolAddressWithDomain(jid)
		if (!layout.sessions.size && (domainType === WAJIDDomains.LID || domainType === WAJIDDomains.HOSTED_LID)) {
			return createAddress(address.name, address.deviceId)
		}

		return resolveLIDSignalAddress(addressToString(address), checkConnection).then(parseAddress)
	}

	/**
	 * Moves the session of a device that is still under the phone number, before anything looks for it under the LID.
	 * This takes the locks of both, so a message that is being handled under the phone number is done first.
	 *
	 * @returns false if the phone number has another LID by now
	 */
	const moveToLid = async ({ sessions }: LidLayout, id: string, resolved: string, checkConnection?: () => void) => {
		const address = parseAddress(resolved)
		const lidUser = lidUserOf(address)
		if (!lidUser) return true
		// the LID of someone who only writes with it can have come from another account
		const pn =
			id === resolved
				? jidDecode((await lidMapping.getPNForLID(`${lidUser}@lid`)) ?? undefined)?.user
				: userOf(parseAddress(id))
		const device = String(address.deviceId)
		return (
			!pn ||
			!sessions.get(pn)?.has(device) ||
			!!(await moveSessions(parsedKeys, lidMapping, layout, pn, lidUser, [device], false, checkConnection))
		)
	}

	let isClosed = false
	const assertOpen = () => {
		if (isClosed) throw new Error('The socket has ended')
	}

	layout.onLid = (pnUser, lidUser) => {
		keepOnlyLidPair(lidMapping, pnUser, lidUser)
		const devices = [...(layout.sessions.get(pnUser) ?? [])]
		if (!devices.length) return
		// What saved the LID can hold the locks that this waits for. Nobody has used the pair yet, and it can still turn
		// out to be wrong, so it replaces no session that works.
		outsideTransactions(auth.keys, () =>
			moveSessions(parsedKeys, lidMapping, layout, pnUser, lidUser, devices, true, assertOpen)
		).catch(error =>
			logger.debug({ err: describeError(error) }, 'sessions stay under the phone number until they are used')
		)
	}

	/** Runs an operation that changes the session with a device, under the address its rows live under. */
	const withSession = async <T>(
		jid: string,
		work: (address: SignalAddress) => Promise<T>,
		{ store: sessionStore, checkConnection }: { store: SignalStore; checkConnection?: () => void } = ordinaryStores
	): Promise<T> => {
		assertOwnTransaction()
		for (let round = 0; round < MAX_ROUNDS; round++) {
			const addrOrP = wireAddress(jid, checkConnection)
			const address = addrOrP instanceof Promise ? await addrOrP : addrOrP
			if (isLidAddress(address)) return work(address)
			const id = addressToString(address)
			const done = await sessionStore.transaction!(
				[
					{ type: 'session', id },
					{ type: 'identity', id }
				],
				async () => {
					// from here on, an operation under the LID waits for this one
					listDevice(layout, 'sessions', userOf(address), String(address.deviceId))
					// while this waited for the lock, the session can have moved
					const isCurrent = (await resolveSignalAddressId(id, lidMapping, { useUSync: false })) === id
					return isCurrent ? { result: await work(address) } : undefined
				}
			)
			if (done) return done.result
		}

		throw changingLidError()
	}

	/**
	 * Runs an operation on the sender key of a group member. It lives under the address the message came from, except in
	 * the layout of whatsmeow, which looks under the LID if it knows it.
	 */
	const withMember = async <T>(
		group: string,
		jid: string,
		work: (address: SignalAddress) => Promise<T>,
		{ store: memberStore, checkConnection }: { store: SignalStore; checkConnection?: () => void } = ordinaryStores
	): Promise<T> => {
		assertOwnTransaction()
		const isPn = isPnUser(jid) || isHostedPnUser(jid)
		if (!(isPn || isLidUser(jid) || isHostedLidUser(jid))) return work(jidToSignalProtocolAddress(jid))
		for (let round = 0; round < MAX_ROUNDS; round++) {
			const findLid = () => lidMapping.getLIDForPN(jid, { useUSync: false })
			const lid = isPn ? await findLid() : jid
			const pn = isPn ? jid : layout.senderKeys.size ? await lidMapping.getPNForLID(jid) : null
			const pnAddress = pn ? jidToSignalProtocolAddress(pn) : undefined
			const address = lid ? jidToSignalProtocolAddress(lid) : pnAddress!
			const isLeft = !!pnAddress && layout.senderKeys.has(`${userOf(pnAddress)}.${pnAddress.deviceId}`)
			if (lid && !isLeft) return work(address)

			const [id, pnId] = [address, pnAddress!].map(member => senderKeyId(group, member)) as [string, string]
			const done = await memberStore.transaction!(
				[...new Set([id, pnId])].map(id => ({ type: 'sender-key', id })),
				async () => {
					if (!lid) {
						listDevice(layout, 'senderKeys', userOf(address), String(address.deviceId))
						// while this waited for the lock, another message can have brought the LID
						if (await findLid()) return undefined
					} else {
						const { [id]: byLid, [pnId]: byPn } = await parsedKeys.get('sender-key', [id, pnId])
						if (byPn) {
							if (!(await isCurrentPair(parsedKeys, lidMapping, userOf(pnAddress!), userOf(address)))) return undefined
							checkConnection?.()
							const merged = byLid ? mergeSenderKeys(byLid, byPn) : byPn
							await parsedKeys.set({ 'sender-key': { [id]: merged, [pnId]: null } })
						}
					}

					return { result: await work(address) }
				}
			)
			if (done) return done.result
		}

		throw changingLidError()
	}

	const getSessionInfo = async (jid: string, checkConnection?: () => void) => {
		assertOwnTransaction()
		return decodeSessionInfo(await loadSession(addressId(jid), checkConnection), jid, logger)
	}

	const validateSession = async (jid: string, sessionScope?: 'status', checkConnection?: () => void) => {
		assertOwnTransaction()
		try {
			const row = await loadRow(addressId(jid), sessionScope === 'status', checkConnection).catch(() => {
				// a move that was stopped doesn't mean that there is no session
				checkConnection?.()
				return undefined
			})
			return checkSessionRow(row, readableRows, auth.creds)
		} catch (error) {
			checkConnection?.()
			return { exists: false, reason: 'validation error' }
		}
	}

	const repository: SignalRepositoryWithLIDStore = {
		supportsStatusSessions: true,
		async decryptGroupMessage(message) {
			const { group, authorJid, msg } = message
			const stores = defaultStoreFor(message)
			try {
				return await withMember(
					group,
					authorJid,
					address => groupDecrypt(stores.store, group, address, msg, options),
					stores
				)
			} catch (error) {
				throw normalizeDecryptError(error)
			}
		},
		async processSenderKeyDistributionMessage(message) {
			const { groupId, distribution } = readDistribution(message)
			return withMember(groupId, message.authorJid, address =>
				processSenderKeyDistribution(store, groupId, address, distribution, options)
			)
		},
		async decryptMessage(message) {
			const { jid, type, ciphertext, sessionScope } = message
			if (sessionScope !== undefined && sessionScope !== 'status') {
				throw new Error('Unsupported session scope')
			}

			if (sessionScope === 'status') {
				const stores = storesFor(message)
				return withSession(jid, address => decryptAt(address, message, stores, options, logger), stores)
			}

			const stores = defaultStoreFor(message)
			return withSession(
				jid,
				async address => {
					try {
						return await decrypt(stores.store, address, { type, ciphertext }, options)
					} catch (error) {
						throw normalizeDecryptError(error)
					}
				},
				stores
			)
		},

		async encryptMessage({ jid, data }) {
			const { type, ciphertext } = await withSession(jid, address => encrypt(store, address, data, options))
			return { type, ciphertext }
		},

		async encryptGroupMessage(message) {
			assertOwnTransaction()
			return encryptForGroup(parsedKeys, store, message, options)
		},

		async getSenderKeyDistributionMessage(message) {
			assertOwnTransaction()
			return createDistribution(store, message, options)
		},

		async hasSenderKey({ group, meId }) {
			const senderName = senderKeyId(group, jidToSignalProtocolAddress(meId))
			const { [senderName]: key } = await auth.keys.get('sender-key', [senderName])
			// the SQL store gives an empty record for a key that can't be read
			return !!key && key.length !== 0
		},

		getSessionInfo: jid => getSessionInfo(jid),

		injectE2ESession: bundle =>
			withSession(bundle.jid, address =>
				injectSessionAt(store, address, bundle, options, readableRows, auth.creds, logger)
			),

		jidToSignalProtocolAddress(jid) {
			return addressId(jid)
		},

		// Optimized direct access to LID mapping store
		lidMapping,

		validateSession: (jid, sessionScope) => validateSession(jid, sessionScope),

		async deleteSession(jids: string[], sessionScope?: 'default' | 'status') {
			if (!jids.length) return
			if (sessionScope !== undefined && sessionScope !== 'default' && sessionScope !== 'status') {
				throw new Error('Unsupported session deletion scope')
			}

			// one by one, as each can move to its LID meanwhile
			for (const jid of jids) {
				await withSession(jid, async address => {
					// Without a scope both ratchets go: callers reset a device, not one channel.
					if (sessionScope !== 'status') await deleteSignalSessions(store, [address])
					if (sessionScope !== 'default') await deleteSignalSessions(statusStore, [address])
				})
			}
		},

		close() {
			isClosed = true
			lidMapping.close()
		},

		async pnsWithSession(pns) {
			return pns.filter(pn => layout.sessions.has(jidDecode(pn)?.user ?? ''))
		},

		async migrateSession(
			fromJid: string,
			toJid: string,
			inbound?: InboundDecryption
		): Promise<{ migrated: number; skipped: number; total: number }> {
			if (!fromJid || (!isLidUser(toJid) && !isHostedLidUser(toJid))) return { migrated: 0, skipped: 0, total: 0 }
			if (!isPnUser(fromJid) && !isHostedPnUser(fromJid)) return { migrated: 0, skipped: 0, total: 1 }

			const pn = jidDecode(fromJid)!
			const lid = jidDecode(toJid)!
			assertOwnTransaction()
			const checkConnection = inbound && (() => stopIfLeft(inbound))
			const reverse = `${lid.user}_reverse`
			const saved = await parsedKeys.get('lid-mapping', [pn.user, reverse])
			const isReplaced = (saved[pn.user] ?? lid.user) !== lid.user || (saved[reverse] ?? pn.user) !== pn.user
			// Another process can have replaced it, so the cache may still have the pair of the message as saved.
			if (isReplaced) forgetLidPair(lidMapping, pn.user, lid.user)
			// Without a message that brought it, the pair can come from an earlier lookup, and the saved one is newer.
			if (inbound || !isReplaced) {
				// The other way round, nobody would find the sessions until the pair is saved.
				await lidMapping.storeLIDPNMappings([{ lid: toJid, pn: fromJid }], { checkConnection })
				const devices = [...(layout.sessions.get(pn.user) ?? [])]
				if (!devices.length) return { migrated: 0, skipped: 0, total: 0 }
				const moved = await moveSessions(
					parsedKeys,
					lidMapping,
					layout,
					pn.user,
					lid.user,
					devices,
					false,
					checkConnection
				)
				if (moved) return moved
			}

			// Nothing is lost: the sessions move to the newer LID when one of them is used.
			const total = layout.sessions.get(pn.user)?.size ?? 0
			return { migrated: 0, skipped: total, total }
		}
	}

	checkedLookups.set(repository.getSessionInfo, getSessionInfo)
	checkedLookups.set(repository.validateSession, (jid, check) => validateSession(jid, undefined, check))
	inboundMigrations.add(repository.migrateSession)
	sessionWriteHooks.set(repository, onWrite)
	return repository
}

function decodeSessionInfo(serialized: Uint8Array | null, jid: string, logger: ILogger) {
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
}

async function injectSessionAt(
	store: SignalStore,
	address: SignalAddress,
	bundle: Parameters<SignalRepositoryWithLIDStore['injectE2ESession']>[0],
	options: SignalOptions,
	readableRows: WeakSet<object>,
	creds: SignalAuthState['creds'],
	logger: ILogger
) {
	const { jid, session, onlyIfMissing } = bundle
	const request = keyRequests.get(bundle)
	const setUp = (sessionStore: SignalStore = store) => {
		logger.trace(
			{ device: address.deviceId, server: jidDecode(jid)?.server, hasPreKey: !!session.preKey },
			'injecting E2EE session'
		)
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

	if (!onlyIfMissing && !request) return setUp()

	// checked under the locks the setup takes, so two answers can't both set up a session
	const id = addressToString(address)
	await store.transaction!(
		[
			{ type: 'session', id },
			{ type: 'identity', id }
		],
		async () => {
			if (request) seeIdentity(creds, session.identityKey, request)
			const row = await store.loadSession(id)
			if (hasUsableSessionRow(row, readableRows, creds)) {
				const identity = await store.loadIdentity(id)
				const isSame = !identity || sameBytes(withoutKeyType(identity), withoutKeyType(session.identityKey))
				// an answer from before an identity change can have set up a session with the old identity, and after the
				// change this answer can be the old one
				if (isSame ? onlyIfMissing : request && isNewerThan(request, identity)) {
					logger.debug({ jid }, 'session was set up in the meantime, keeping it')
					return
				}
			}

			// The key store does not cache misses. This read belongs to this setup alone, under the same locks.
			await setUp(
				Object.assign(Object.create(store) as SignalStore, {
					loadSession: (key: string) => (key === id ? row : store.loadSession(key)),
					commit: (writes: SignalWrites) => {
						for (const key in writes.identities) undatedIdentities.add(writes.identities[key]!)
						return store.commit(writes)
					}
				})
			)
		}
	)
}

/**
 * Whether a pair is still what all accounts of the database share. Another one can have replaced it since it was
 * cached here, and to move keys to the LID of someone else would delete them.
 */
async function isCurrentPair(
	parsedKeys: SignalKeyStoreWithRecordTransaction,
	lidMapping: LIDMappingStore,
	pnUser: string,
	lidUser: string
) {
	const { [pnUser]: current } = await parsedKeys.get('lid-mapping', [pnUser])
	if (current === lidUser) return true
	forgetLidPair(lidMapping, pnUser, lidUser)
	return false
}

/**
 * Moves the sessions of devices to the LID, under the locks of all names they can have.
 *
 * @param onlyNew - leave those alone that have a session under the LID too
 * @param checkConnection - throws if nobody waits for the move any more
 * @returns undefined if the phone number has another LID by now
 */
async function moveSessions(
	parsedKeys: SignalKeyStoreWithRecordTransaction,
	lidMapping: LIDMappingStore,
	layout: LidLayout,
	pnUser: string,
	lidUser: string,
	devices: Iterable<string>,
	onlyNew = false,
	checkConnection?: () => void
) {
	const { sessionIds, routes } = sessionRoutes(pnUser, lidUser, devices)
	const records: RecordRef[] = sessionIds.map(id => ({ type: 'session', id }))
	sessionMoves.add(records)
	// whatsmeow keeps identities under the same address as sessions, Baileys finds them again without that
	const identityIds = sessionIds.filter(id => !id.endsWith(statusSessionId('')))
	for (const id of identityIds) records.push({ type: 'identity-key', id })
	let stopped: { error: unknown } | undefined
	// Stopping is no failure: the transaction ends normally, and saves what others put into it.
	const isStopped = () => {
		try {
			checkConnection?.()
		} catch (error) {
			stopped = { error }
		}

		return !!stopped
	}

	const result = await parsedKeys.transactWith({ records }, async () => {
		const isCurrent = await isCurrentPair(parsedKeys, lidMapping, pnUser, lidUser)
		// also with an outdated pair, which the caller of the last round would save again
		if (isStopped() || !isCurrent) return undefined
		const sessions = await parsedKeys.get('session', sessionIds)
		const identities = await parsedKeys.get('identity-key', identityIds)
		// The reads may have waited past the end of the socket. Without sessions, the caller would still save the pair.
		if (isStopped()) return undefined
		const updates: NonNullable<SignalDataSet['session']> = {}
		const identityUpdates: NonNullable<SignalDataSet['identity-key']> = {}
		// Counted per device, so a chat and a status row of one device count once.
		const seenDevices = new Set<string>()
		const migratedDevices = new Set<string>()

		// sessions of older versions have no saved identity
		const identityOf = (id: string) =>
			identities[id] ?? sessionIdentityOf(sessions[id]) ?? sessionIdentityOf(sessions[statusSessionId(id)])
		// another identity there means that one of the two is not of this contact, or out of date
		const isTaken = ({ plain, hosted, target }: (typeof routes)[number]) => {
			const identity = !target.endsWith(statusSessionId('')) ? identityOf(target) : undefined
			const isOther = (row?: string) => {
				const other = identity && row ? identityOf(row) : undefined
				return !!identity && !!other && !sameBytes(withoutKeyType(other), withoutKeyType(identity))
			}

			return !!sessions[target] || isOther(plain) || isOther(hosted)
		}

		const taken = new Set(onlyNew ? routes.filter(isTaken).map(({ device }) => device) : [])
		const rate = (id: string) => (hasOpenSession(sessions[id]) ? 2 : sessions[id] ? 1 : 0)
		for (const { plain, hosted, target, device } of routes) {
			// the route of a status session has no identity of its own
			if (taken.has(device) || !identityIds.includes(target)) continue
			const aliases = hosted ? [hosted, plain] : [plain]
			if (aliases.some(id => sessions[id] || sessions[statusSessionId(id)])) seenDevices.add(device)
			const rows = [target, ...aliases].map(address => ({
				address,
				identity: identityOf(address),
				chat: rate(address),
				status: rate(statusSessionId(address))
			}))
			for (const address of findOtherIdentities(rows)) {
				const status = statusSessionId(address)
				if (sessions[address]) updates[address] = null
				if (sessions[status]) updates[status] = null
				delete sessions[address]
				delete sessions[status]
				identityUpdates[address] = null
				delete identities[address]
			}
		}

		for (const { plain, hosted, target, device } of routes) {
			if (taken.has(device)) continue
			const plainSession = sessions[plain]
			const hostedSession = hosted ? sessions[hosted] : undefined
			if (!plainSession && !hostedSession) continue
			seenDevices.add(device)

			// A live LID takes precedence. A live hosted PN takes precedence over its plain alias.
			if (updates[target] || hasOpenSession(sessions[target])) continue
			const source = hosted && (hasOpenSession(hostedSession) || !plainSession) ? hosted : plain
			const session = sessions[source]!
			// late messages can still need an archived one, and here nobody would find it under the phone number
			if (!hasOpenSession(session) && sessions[target]) continue

			updates[target] = session
			updates[source] = null
			if (identities[source]) identityUpdates[target] = identities[source]
			migratedDevices.add(device)
		}

		// whatsmeow replaces the rows of a LID by those that are still under the phone number, however old they are
		for (const { plain, hosted, target, device } of routes) {
			if (taken.has(device)) continue
			for (const alias of hosted ? [hosted, plain] : [plain]) {
				if (sessions[alias]) updates[alias] = null
				if (!identities[alias]) continue
				if (!identities[target]) identityUpdates[target] ||= identities[alias]!
				identityUpdates[alias] = null
			}
		}

		const total = seenDevices.size
		const migrated = migratedDevices.size
		const hasIdentities = Object.keys(identityUpdates).length > 0
		if (hasIdentities || Object.keys(updates).length) {
			await parsedKeys.set({ session: updates, ...(hasIdentities ? { 'identity-key': identityUpdates } : {}) })
		}

		return { migrated, skipped: total - migrated, total, taken }
	})
	if (stopped) throw stopped.error
	if (!result) return undefined
	const { taken, ...counts } = result
	const left = layout.sessions.get(pnUser)
	for (const device of devices) if (!taken.has(device)) left?.delete(device)
	if (!left?.size) layout.sessions.delete(pnUser)
	return counts
}

const jidToSignalProtocolAddressWithDomain = (
	jid: string
): { address: SignalAddress; domainType: number | undefined } => {
	const decoded = jidDecode(jid)!
	const { user, device, server, domainType } = decoded

	if (!user) {
		throw new Error(
			`JID decoded but user is empty: "${jid}" -> user: "${user}", server: "${server}", device: ${device}`
		)
	}

	const signalUser = domainType !== WAJIDDomains.WHATSAPP ? `${user}_${domainType}` : user
	const finalDevice = device || 0

	if (device === WADeviceId.COEXISTENCE && decoded.server !== 'hosted' && decoded.server !== 'hosted.lid') {
		throw new Error('Unexpected non-hosted device JID with device 99. This ID seems invalid. ID:' + jid)
	}

	return { address: { name: signalUser, deviceId: finalDevice }, domainType }
}

const jidToSignalProtocolAddress = (jid: string): SignalAddress => jidToSignalProtocolAddressWithDomain(jid).address

const addressId = (jid: string): string => addressToString(jidToSignalProtocolAddress(jid))

const userOf = ({ name }: SignalAddress) => {
	const sep = name.indexOf('_')
	return sep === -1 ? name : name.slice(0, sep)
}

const isLidAddress = ({ name }: SignalAddress) => {
	const sep = name.indexOf('_')
	if (sep === -1) return false
	const domainType = Number(name.slice(sep + 1))
	return domainType === WAJIDDomains.LID || domainType === WAJIDDomains.HOSTED_LID
}

/** The LID in an address, or undefined if it has something else. */
const lidUserOf = (address: SignalAddress) => (isLidAddress(address) ? userOf(address) : undefined)

/**
 * Releases around 6.17.16 stored a sender key as the bare array of state
 * structures, which the store hands back as a JS array rather than bytes. The
 * core reads the legacy record from its JSON text, so re-encode it. Message
 * keys without a seed (written as `{}` by those releases) cannot decrypt
 * anything and are dropped.
 */
export const normalizeStoredSenderKey = (stored: unknown): Uint8Array => {
	if (!Array.isArray(stored)) return stored as Uint8Array
	// Some stores return the original bytes as a plain array.
	if (typeof stored[0] === 'number') return Uint8Array.from(stored)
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
	onSessionWrite?: { fn?: SessionWriteListener }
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
		transaction: (records, work) => {
			const mapped = new Array<RecordRef>(records.length)
			for (let i = 0; i < records.length; i++) {
				const record = records[i]!
				mapped[i] = { type: STORE_TYPES[record.type], id: record.id }
			}

			return keys.transactWith({ records: mapped }, work)
		},
		commit: (writes: SignalWrites) => {
			const update: SignalDataSet = {}
			if (writes.sessions) {
				update.session = writes.sessions as SignalDataSet['session']
				const onWrite = onSessionWrite?.fn
				for (const id in writes.sessions) {
					const row = writes.sessions[id]
					if (isLegacySessionRecord(row)) readableRows.add(row)
					if (onWrite && row && !isLidSessionId(id)) onWrite(id)
				}
			}

			if (writes.identities) {
				update['identity-key'] = writes.identities
				for (const id in writes.identities) seeIdentity(creds, writes.identities[id]!)
			}

			if (writes.preKeys) update['pre-key'] = writes.preKeys
			if (writes.senderKeys) update['sender-key'] = writes.senderKeys
			return keys.set(update)
		}
	}
}

/** Status publications use their own pairwise ratchet with a peer, stored beside the chat row. */
const statusSessionId = (id: string) => `${id}_status`

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, i) => byte === b[i])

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
	if (!baseKey || !identityKey || !identity || !sameBytes(identity, identityKey)) {
		throw missingPreKey
	}

	const replaceEntry = isLegacySessionRecord(row)
		? findArchivedEntry(row, baseKey, identity)
		: row && findArchivedState(row, baseKey, identity)
	if (!replaceEntry) throw missingPreKey

	const archivedStore: SignalStore = Object.assign(Object.create(store) as SignalStore, {
		async commit({ sessions, preKeys }: SignalWrites) {
			const session = sessions?.[id]
			// anything but this entry reopened means the core opened a session of its own: write nothing
			const updated = preKeys || !session ? undefined : replaceEntry(session)
			if (!updated) throw missingPreKey
			await store.commit({ sessions: { [id]: updated } })
		}
	})
	return decrypt(archivedStore, address, { type: 'pkmsg', ciphertext }, options)
}

/** Gives the row with its archived session as it is in `opened`, where the core reopened it, or undefined if it didn't. */
type ReplaceEntry = (opened: StoredSession) => StoredSession | undefined

function findArchivedEntry(
	row: LegacySessionRecord,
	baseKey: Uint8Array,
	identity: Uint8Array
): ReplaceEntry | undefined {
	const entryId = Buffer.from(baseKey).toString('base64')
	const trustedIdentity = Buffer.from(identity).toString('base64')
	/** When the entry was closed (-1 while open), or undefined when it is not the session of this handshake */
	const closedAt = (record: LegacySessionRecord) => {
		const info: { baseKey?: string; closed?: number; remoteIdentityKey?: string } | undefined =
			record._sessions?.[entryId]?.indexInfo
		return info?.baseKey === entryId && info.remoteIdentityKey === trustedIdentity ? info.closed : undefined
	}

	const closed = closedAt(row)
	if (closed === undefined || !(closed >= 0)) return undefined

	return opened => {
		if (!isLegacySessionRecord(opened) || closedAt(opened) !== -1) return undefined
		const entry = opened._sessions![entryId]!
		const { skippedMessageKeyLimit = row.skippedMessageKeyLimit } = opened
		return {
			...row,
			...(skippedMessageKeyLimit === undefined ? {} : { skippedMessageKeyLimit }),
			_sessions: { ...row._sessions, [entryId]: { ...entry, indexInfo: { ...entry.indexInfo, closed } } }
		}
	}
}

/** The same for the core's own records, where the first field is the open session and the second ones are archived. */
function findArchivedState(row: Uint8Array, baseKey: Uint8Array, identity: Uint8Array): ReplaceEntry | undefined {
	const isEntry = (state: unknown) => {
		if (!(state instanceof Uint8Array)) return false
		const { aliceBaseKey, remoteIdentityPublic } = proto.SessionStructure.decode(state)
		return (
			!!aliceBaseKey?.length &&
			!!remoteIdentityPublic?.length &&
			sameBytes(withoutKeyType(aliceBaseKey), withoutKeyType(baseKey)) &&
			sameBytes(withoutKeyType(remoteIdentityPublic), withoutKeyType(identity))
		)
	}

	const fields = [...readFields(row)]
	const position = fields.findIndex(({ field, value }) => field === 2 && isEntry(value))
	if (position < 0) return undefined

	return opened => {
		if (isLegacySessionRecord(opened)) return undefined
		const current = [...readFields(opened)].find(({ field }) => field === 1)?.value
		if (!isEntry(current)) return undefined
		return Buffer.concat(
			fields.map(({ field, value }, i) => {
				if (typeof value === 'number') return varintField(field, value)
				return bytesField(field, i === position ? (current as Uint8Array) : value)
			})
		)
	}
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

class ScopedSignalStore implements SignalStore {
	private readonly isStatus: boolean

	constructor(
		private readonly base: SignalStore,
		scope: 'default' | 'status'
	) {
		this.isStatus = scope === 'status'
	}

	getLocalIdentity() {
		return this.base.getLocalIdentity()
	}

	loadSession(id: string) {
		return this.base.loadSession(this.isStatus ? statusSessionId(id) : id)
	}

	loadIdentity(id: string) {
		return this.base.loadIdentity(id)
	}

	loadPreKey(id: number) {
		return this.base.loadPreKey(id)
	}

	loadSignedPreKey(id: number) {
		return this.base.loadSignedPreKey(id)
	}

	loadSenderKey(id: string) {
		return this.base.loadSenderKey(id)
	}

	transaction<T>(records: Parameters<NonNullable<SignalStore['transaction']>>[0], work: () => Promise<T>) {
		const expanded: { type: RecordType; id: string }[] = []
		for (let i = 0; i < records.length; i++) {
			const record = records[i]!
			if (record.type === 'session') {
				expanded.push({ type: 'session', id: record.id }, { type: 'session', id: statusSessionId(record.id) })
			} else {
				expanded.push(record)
			}
		}

		return this.base.transaction!(expanded, work)
	}

	commit(writes: SignalWrites) {
		// Fast path for steady-state default-scope messages: no identity change and no row-id remapping.
		if (!this.isStatus && !writes.identities) {
			return this.base.commit(writes)
		}

		return this.commitWithRemapOrIdentity(writes)
	}

	private async commitWithRemapOrIdentity(writes: SignalWrites) {
		const sessions: NonNullable<SignalWrites['sessions']> = {}
		let hasSessions = false
		if (writes.sessions) {
			for (const id in writes.sessions) {
				sessions[this.isStatus ? statusSessionId(id) : id] = writes.sessions[id]!
				hasSessions = true
			}
		}

		if (writes.identities) {
			for (const id in writes.identities) {
				const identity = writes.identities[id]!
				const previous = await this.base.loadIdentity(id)
				const sibling = this.isStatus ? id : statusSessionId(id)
				if (previous && !sameBytes(previous, identity) && !(sibling in sessions)) {
					sessions[sibling] = null
					hasSessions = true
				}
			}
		}

		return this.base.commit(hasSessions ? { ...writes, sessions } : writes)
	}
}

/**
 * The chat and status ratchets with one peer share its identity key. `scope`
 * selects which session row an operation reads and writes; both rows are locked
 * together, so an identity replacement seen through either scope clears the
 * other ratchet in the same commit.
 */
function scopedSignalStore(base: SignalStore, scope: 'default' | 'status'): SignalStore {
	return new ScopedSignalStore(base, scope)
}

/** The stored session row for an address, looked up under its LID once one is known. */
function sessionRowLoader(
	{ keys }: SignalAuthState,
	resolve: (id: string, checkConnection?: () => void) => Promise<string>
) {
	return async (
		id: string,
		statusSession = false,
		checkConnection?: () => void
	): Promise<StoredSession | undefined> => {
		const resolved = await resolve(id, checkConnection)
		const wireJid = statusSession ? statusSessionId(resolved) : resolved
		const { [wireJid]: row } = await keys.get('session', [wireJid])
		return row
	}
}

/** A 6.x row as the core's native bytes, or `null` when it has no open session. Throws when the core can't read it. */
export function importOpenLegacyRow(row: LegacySessionRecord, creds: SignalAuthState['creds']): Uint8Array | null {
	if (!hasOpenLegacySession(row)) return null

	return importLegacySessionRecordV1(
		toTypedRecord(row),
		{ identityKey: generateSignalPubKey(creds.signedIdentityKey.public), registrationId: creds.registrationId },
		legacySkippedKeyLimit(row)
	)
}
