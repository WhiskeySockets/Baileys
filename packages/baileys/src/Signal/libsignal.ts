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
import { LEGACY_NAMESPACE, locksOf } from '../Utils/lock-manager'
import type { ILogger } from '../Utils/logger'
import { sqliteStores } from '../Utils/sqlite-stores'
import { isHostedLidUser, isHostedPnUser, isLidUser, isPnUser, jidDecode, jidEncode, WAJIDDomains } from '../WABinary'
import { LIDMappingStore, pairSaves, type PlannedPairs } from './lid-mapping'
import { type SessionGroupMover, sessionGroupMovers } from './session-groups'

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

/** Enough to make the cost of a write small per contact, and few enough that a group takes little time. */
const SESSIONS_PER_WRITE = 32

/** the lock `LIDMappingStore` saves pairs with */
const PAIRS_LOCK = { namespace: LEGACY_NAMESPACE, id: 'lid-mapping' }

const isMovable = (pn: string, lid: string) =>
	(isPnUser(pn) || isHostedPnUser(pn)) && (isLidUser(lid) || isHostedLidUser(lid))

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
	// Bound delegate so repository methods can pre-resolve before acquiring locks.
	const resolveLIDSignalAddress = (id: string) => resolveSignalAddressId(id, lidMapping)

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

	type SessionMove = {
		pair: LIDMapping
		user: string
		/** the device list this was planned with */
		listed: string[] | undefined
		records: RecordRef[]
		sessionIds: string[]
		routes: { plain: string; hosted?: string; target: string; device: string }[]
	}

	/** The rows a contact's sessions may be in, and where each one belongs. */
	const planMove = async (pair: LIDMapping, userDevices: string[] | undefined): Promise<SessionMove> => {
		const pn = jidDecode(pair.pn)!
		const lid = jidDecode(pair.lid)!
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
		const routes: SessionMove['routes'] = []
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
		return { pair, user: pn.user, listed: userDevices, records, sessionIds, routes }
	}

	const planMoves = async (pairs: LIDMapping[]) => {
		const users = pairs.map(({ pn }) => jidDecode(pn)!.user)
		const deviceLists = await parsedKeys.get('device-list', users)
		const moves: SessionMove[] = []
		for (const [i, pair] of pairs.entries()) moves.push(await planMove(pair, deviceLists[users[i]!]))

		return moves
	}

	/** What moving these sessions writes. */
	const movedRows = (
		{ routes }: SessionMove,
		sessions: { [id: string]: SignalDataTypeMap['session'] }
	): { updates: NonNullable<SignalDataSet['session']>; migrated: number; total: number } => {
		const updates: NonNullable<SignalDataSet['session']> = {}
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

		return { updates, migrated: migratedDevices.size, total: seenDevices.size }
	}

	/**
	 * Moves the sessions of many contacts and saves their pairs, a group with each write. A contact somebody is using is
	 * left for its own turn, so one that is busy for long doesn't hold up the others.
	 */
	const moveSessions: SessionGroupMover = async pairs => {
		const locks = locksOf.get(auth.keys)
		if (!locks?.isFree || !sqliteStores.has(auth.keys) || parsedKeys.isInTransaction()) return pairs
		// an app that replaced how a pair is saved still gets each one
		if (lidMapping.storeLIDPNMappings !== pairSaves.original) return pairs

		const alone = new Set<LIDMapping>()
		const together: LIDMapping[] = []
		const seen = new Set<string>()
		for (const pair of pairs) {
			const users = [`pn:${jidDecode(pair.pn)?.user}`, `lid:${jidDecode(pair.lid)?.user}`]
			// The last pair of a contact wins, so another one for the same contact has to come after the first.
			if (!isMovable(pair.pn, pair.lid) || users.some(user => seen.has(user))) alone.add(pair)
			else together.push(pair)
			for (const user of users) seen.add(user)
		}

		for (let i = 0; i < together.length; i += SESSIONS_PER_WRITE) {
			const group = together.slice(i, i + SESSIONS_PER_WRITE)
			let moves: SessionMove[] = []
			for (let tries = 0; tries < 3; tries++) {
				// waits for the lock on the pairs without holding any other
				if (!locks.isFree(PAIRS_LOCK)) await locks.withLock(PAIRS_LOCK, () => {})
				moves = await planMoves(group)
				if (locks.isFree(PAIRS_LOCK)) break
			}

			// No `await` between here and the transaction: all its locks are free, so it takes them at once.
			const free = locks.isFree(PAIRS_LOCK)
				? moves.filter(({ records }) => records.every(({ type, id }) => locks.isFree?.({ namespace: type, id })))
				: []
			const done = free.length ? await moveFree(free) : new Set()
			for (const pair of group) if (!done.has(pair)) alone.add(pair)
		}

		return pairs.filter(pair => alone.has(pair))
	}

	/** Returns the pairs that are done: the moved ones, and those without a session to move. */
	const moveFree = async (moves: SessionMove[]) => {
		const done = new Set<LIDMapping>()
		// a lock of `transaction` is taken like that of a record, only its namespace isn't a type of record
		const pairsLock = { type: PAIRS_LOCK.namespace as SignalDataType, id: PAIRS_LOCK.id }
		const records = [pairsLock, ...moves.flatMap(move => move.records)]
		let plan: PlannedPairs | undefined
		const endSave = (saved: boolean) => {
			if (plan) pairSaves.end(lidMapping, plan, saved)
		}

		try {
			await parsedKeys.transactWith({ records }, async () => {
				const sessions = await parsedKeys.get(
					'session',
					moves.flatMap(({ sessionIds }) => sessionIds)
				)
				const deviceLists = await parsedKeys.get(
					'device-list',
					moves.map(({ user }) => user)
				)
				const updates: SignalDataSet['session'] = {}
				const moved: LIDMapping[] = []
				for (const move of moves) {
					// planned with a list that has changed since: other rows may have to move
					if (deviceLists[move.user]?.join() !== move.listed?.join()) continue
					done.add(move.pair)
					const result = movedRows(move, sessions)
					if (!result.migrated) continue
					Object.assign(updates, result.updates)
					moved.push(move.pair)
				}

				if (!moved.length) return
				const planned = await pairSaves.plan(lidMapping, moved)
				plan = planned

				// a moved session is only found through its pair, so both are saved with one write
				await parsedKeys.set({ session: updates, ...(planned && { 'lid-mapping': planned.data }) })
			})
		} catch (err) {
			endSave(false)
			throw err
		}

		endSave(true)
		return done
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

	const sharedStore = signalStore(auth, parsedKeys, readableRows)
	const store = scopedSignalStore(sharedStore, 'default')
	const statusStore = scopedSignalStore(sharedStore, 'status')
	const options: SignalOptions = { logger }

	/**
	 * The address the session rows live under: a PN address resolves to its
	 * LID once a mapping exists, so PN and LID operations share one row and lock.
	 */
	const wireAddress = async (jid: string): Promise<SignalAddress> =>
		parseAddress(await resolveLIDSignalAddress(addressId(jid)))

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

			const address = await wireAddress(jid)
			try {
				if (sessionScope === 'status' && type === 'pkmsg') {
					return await decryptStatusHandshake(address, ciphertext)
				}

				return await decrypt(sessionScope === 'status' ? statusStore : store, address, { type, ciphertext }, options)
			} catch (error) {
				throw normalizeDecryptError(error)
			}
		},

		async encryptMessage({ jid, data }) {
			const { type, ciphertext } = await encrypt(store, await wireAddress(jid), data, options)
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
			const address = await wireAddress(jid)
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
			await store.transaction!(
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
					await setUp({ ...store, loadSession: key => (key === id ? row : store.loadSession(key)) })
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
				addresses.push(await wireAddress(jid))
			}

			// Without a scope both ratchets go: callers reset a device, not one channel.
			if (sessionScope !== 'status') await deleteSignalSessions(store, addresses)
			if (sessionScope !== 'default') await deleteSignalSessions(statusStore, addresses)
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

			const [move] = (await planMoves([{ pn: fromJid, lid: toJid }])) as [SessionMove]
			return parsedKeys.transactWith({ records: move.records }, async () => {
				const { updates, migrated, total } = movedRows(move, await parsedKeys.get('session', move.sessionIds))
				if (migrated) await parsedKeys.set({ session: updates })
				return { migrated, skipped: total - migrated, total }
			})
		}
	}

	sessionGroupMovers.set(repository.migrateSession, { lidMapping, move: moveSessions })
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
	readableRows: WeakSet<object>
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
				for (const row of Object.values(writes.sessions)) {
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
