import { Boom } from '@hapi/boom'
import type { LegacySnapshotSession, SignalChanges, SignalSnapshot, SignalStorage } from '@whiskeysockets/baileys-core'
import {
	decryptPreKeyWithSnapshot,
	decryptWhisperWithSnapshot,
	encryptWithSnapshot,
	GroupCipher,
	GroupSessionBuilder,
	hasLogger,
	importLegacySessionRecordV1,
	processBundleWithSnapshot,
	projectLegacySessionRecordV1,
	ProtocolAddress,
	readSessionSkippedKeyLimit,
	SenderKeyDistributionMessage,
	SenderKeyName,
	SessionRecord,
	setLogger
} from '@whiskeysockets/baileys-core'
import { proto } from '../../WAProto/index.js'
import type {
	LIDMapping,
	RecordRef,
	SignalAuthState,
	SignalDataSet,
	SignalDataTypeMap,
	SignalKeyStoreWithRecordTransaction,
	SignalKeyStoreWithTransaction
} from '../Types'
import type { SignalRepositoryWithLIDStore } from '../Types/Signal'
import { generateSignalPubKey } from '../Utils/crypto'
import { MISSING_KEYS_ERROR_TEXT } from '../Utils/decode-wa-message'
import type { ILogger } from '../Utils/logger'
import { isHostedLidUser, isHostedPnUser, isLidUser, isPnUser, jidDecode, jidEncode, WAJIDDomains } from '../WABinary'
import { hasOpenLegacySession, isLegacySessionRecord, legacySkippedKeyLimit } from './legacy-session'
import { fromTypedRecord, toTypedRecord } from './legacy-session-codec'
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
 * The bridge rejects with plain strings. Callers match on `.message` and log
 * `err.stack`, so hand them a real Error while keeping the text intact.
 */
function asError(error: unknown): Error {
	if (error instanceof Error) {
		return error
	}

	return new Error(typeof error === 'string' ? error : String(error))
}

/**
 * The JS libsignal reported an already-consumed message key as
 * `MISSING_KEYS_ERROR_TEXT`, which the receive path matches to ACK the stanza
 * (487) instead of asking the peer to resend. The bridge rejects the same case
 * with a Debug-formatted `DuplicatedMessage(chain, counter)` — and throws plain
 * strings, not Errors — so map it back onto the text messages-recv understands.
 * Without this a redelivered ciphertext drives a pointless retry/resend loop.
 */
function normalizeDecryptError(error: unknown): Error {
	const message = typeof error === 'string' ? error : error instanceof Error ? error.message : ''
	if (message.includes('DuplicatedMessage')) {
		return new Boom(MISSING_KEYS_ERROR_TEXT, { data: { cause: message } })
	}

	return asError(error)
}

/** The bridge refuses a session it cannot decode; the row has to be replaced. */
function isUnreadableSession(error: unknown): boolean {
	const message = typeof error === 'string' ? error : error instanceof Error ? error.message : ''
	return message.includes('snapshot.session')
}

function toStoredSession({ record, skippedKeyLimit }: LegacySnapshotSession): SignalDataTypeMap['session'] {
	const stored = fromTypedRecord(record)
	if (skippedKeyLimit !== undefined) stored.skippedMessageKeyLimit = skippedKeyLimit
	return stored as unknown as SignalDataTypeMap['session']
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

/** Does a stored session row — bridge bytes or a pre-WASM record — hold a live state? */
function hasOpenSession(stored: Uint8Array | undefined): boolean {
	if (!stored) {
		return false
	}

	if (isLegacySessionRecord(stored)) {
		return hasOpenLegacySession(stored)
	}

	try {
		const record = SessionRecord.deserialize(stored)
		try {
			return record.haveOpenSession()
		} finally {
			record.free()
		}
	} catch {
		return false
	}
}

/**
 * The one-time pre-key a prekey message will consume, read from its header so
 * the caller can put it in the snapshot instead of the operation fetching it.
 */
function preKeyIdFrom(ciphertext: Uint8Array): number | undefined {
	try {
		const parsed = proto.PreKeySignalMessage.decode(ciphertext.subarray(1))
		return typeof parsed.preKeyId === 'number' ? parsed.preKeyId : undefined
	} catch {
		return undefined
	}
}

export function makeLibSignalRepository(
	auth: SignalAuthState,
	logger: ILogger,
	pnToLIDFunc?: (jids: string[]) => Promise<LIDMapping[] | undefined>
): SignalRepositoryWithLIDStore {
	if (!hasLogger()) {
		setLogger(logger)
	}

	const lidMapping = new LIDMappingStore(auth.keys as SignalKeyStoreWithTransaction, logger, pnToLIDFunc)
	const storage = signalStorage(auth, lidMapping)
	// Bound delegate so repository methods can pre-resolve before acquiring locks.
	const resolveLIDSignalAddress = (id: string) => resolveSignalAddressId(id, lidMapping)

	// Baileys' `addTransactionCapability` returns a store with `transactWith`
	// implemented; narrow to the record-transaction variant so the internal
	// call sites don't have to null-check the (publicly optional) method.
	const parsedKeys = auth.keys as SignalKeyStoreWithRecordTransaction
	const { creds } = auth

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

	const withSenderKey = <T>(
		group: string,
		jid: string,
		run: (name: SenderKeyName, address: ProtocolAddress) => Promise<T>
	) =>
		withWasmHandle(jidToSignalProtocolAddress(jid), address =>
			withWasmHandle(new SenderKeyName(group, address), name =>
				parsedKeys.transactWith({ records: [{ type: 'sender-key', id: name.toString() }] }, () => run(name, address))
			)
		)

	const createSenderKeyDistribution = (name: SenderKeyName) =>
		withWasmHandle(new GroupSessionBuilder(storage), async builder =>
			withWasmHandle(await builder.create(name), message => message.serialize())
		)

	// Signal takes a snapshot and returns session, identity and pre-key changes
	// together, so the host can persist them before publishing the result.
	const withSession = async <T extends { changes: SignalChanges }>(
		jid: string,
		run: (snapshot: SignalSnapshot, address: ProtocolAddress) => Promise<T>,
		incomingPreKey?: { id: number | undefined }
	): Promise<T> => {
		const address = jidToSignalProtocolAddress(jid)
		try {
			const wireJid = await resolveLIDSignalAddress(address.toString())

			// Applying a changeset can replace both rows. Lock their resolved IDs
			// together so another operation cannot observe a mismatched identity and session.
			return await parsedKeys.transactWith(
				{
					records: [
						{ type: 'session', id: wireJid },
						{ type: 'identity-key', id: wireJid }
					]
				},
				async () => {
					const [sessions, identities] = await Promise.all([
						parsedKeys.get('session', [wireJid]),
						parsedKeys.get('identity-key', [wireJid])
					])

					let preKeys: SignalSnapshot['preKeys']
					const id = incomingPreKey?.id
					if (id !== undefined) {
						const { [id]: stored } = await parsedKeys.get('pre-key', [String(id)])
						if (stored) {
							preKeys = [{ id, keyPair: { public: stored.public, private: stored.private } }]
						}
					}

					const stored = sessions[wireJid]
					const snapshot: SignalSnapshot = {
						identity: {
							public: creds.signedIdentityKey.public,
							private: creds.signedIdentityKey.private
						},
						registrationId: creds.registrationId,
						projectLegacySession: true,
						peerIdentity: identities[wireJid]
					}
					if (isLegacySessionRecord(stored)) {
						try {
							snapshot.legacySession = { record: toTypedRecord(stored) }
							const limit = legacySkippedKeyLimit(stored)
							if (limit !== undefined) snapshot.legacySession.skippedKeyLimit = limit
						} catch (error) {
							logger.warn({ wireJid, err: error }, 'stored session is unreadable, treating it as absent')
						}
					} else {
						snapshot.session = stored
					}

					if (preKeys) snapshot.preKeys = preKeys
					if (incomingPreKey) {
						const { keyId, keyPair, signature } = creds.signedPreKey
						snapshot.signedPreKeys = [{ id: keyId, keyPair, signature }]
					}

					let result: T
					try {
						result = await run(snapshot, address)
					} catch (error) {
						const failure = asError(error)
						if (
							!snapshot.legacySession ||
							!failure.message.startsWith('snapshot.legacySession:') ||
							('code' in failure && failure.code === 'LEGACY_SESSION_IMPORT_LIMIT')
						) {
							throw failure
						}

						logger.warn({ wireJid, err: failure }, 'stored session is unreadable, treating it as absent')
						delete snapshot.legacySession
						try {
							result = await run(snapshot, address)
						} catch (retryError) {
							throw asError(retryError)
						}
					}

					await applyChanges(wireJid, result.changes)
					return result
				}
			)
		} finally {
			address.free()
		}
	}

	/**
	 * One write for everything the operation touched. Absent fields are left
	 * alone: rewriting an untouched record would clobber a concurrent update.
	 */
	const applyChanges = async (wireJid: string, changes: SignalChanges) => {
		const update: SignalDataSet = {}

		if (changes.sessionCleared) {
			update.session = { [wireJid]: null }
		} else if (changes.legacySession) {
			update.session = { [wireJid]: toStoredSession(changes.legacySession) }
		} else if (changes.session) {
			throw new Error('bridge returned a native session for a legacy store')
		}

		if (changes.identity) {
			update['identity-key'] = { [wireJid]: changes.identity }
		}

		if (changes.removedPreKeyId !== undefined) {
			update['pre-key'] = { [changes.removedPreKeyId]: null }
		}

		if (Object.keys(update).length) {
			await parsedKeys.set(update)
		}
	}

	const repository: SignalRepositoryWithLIDStore = {
		decryptGroupMessage({ group, authorJid, msg }) {
			return withSenderKey(group, authorJid, (_, address) =>
				withWasmHandle(new GroupCipher(storage, group, address), cipher => cipher.decrypt(msg))
			)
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

			return withSenderKey(groupId, authorJid, name =>
				withWasmHandle(SenderKeyDistributionMessage.deserialize(distribution), message =>
					withWasmHandle(new GroupSessionBuilder(storage), builder => builder.process(name, message))
				)
			)
		},
		async decryptMessage({ jid, type, ciphertext }) {
			// A prekey message names the one-time key it consumes, so the snapshot
			// can carry it: the operation never has to reach back for a record.
			const incomingPreKey = type === 'pkmsg' ? { id: preKeyIdFrom(ciphertext) } : undefined

			const { plaintext } = await withSession(
				jid,
				async (snapshot, address) => {
					try {
						let out
						if (type === 'pkmsg') {
							try {
								out = await decryptPreKeyWithSnapshot(snapshot, address, ciphertext)
							} catch (error) {
								// The row is there but the bridge cannot read it. A prekey
								// message carries everything needed to build a replacement,
								// so retry without it rather than leaving the conversation
								// stuck on a record only a manual delete would clear.
								if (!snapshot.session || !isUnreadableSession(error)) {
									throw error
								}

								logger.warn({ jid }, 'stored session is unreadable, rebuilding from the prekey message')
								out = await decryptPreKeyWithSnapshot({ ...snapshot, session: undefined }, address, ciphertext)
							}
						} else {
							out = await decryptWhisperWithSnapshot(snapshot, address, ciphertext)
						}

						if (out.changes.sessionCleared) {
							logger.info({ jid }, 'identity key changed, session will be re-established')
						}

						return out
					} catch (error) {
						throw normalizeDecryptError(error)
					}
				},
				incomingPreKey
			)

			return plaintext
		},

		async encryptMessage({ jid, data }) {
			const out = await withSession(jid, (snapshot, address) => encryptWithSnapshot(snapshot, address, data))
			return { type: out.messageType === 3 ? 'pkmsg' : 'msg', ciphertext: out.ciphertext }
		},

		async encryptGroupMessage({ group, meId, data }) {
			return withSenderKey(group, meId, async (name, address) => {
				const senderKeyDistributionMessage = await createSenderKeyDistribution(name)
				const ciphertext = await withWasmHandle(new GroupCipher(storage, group, address), cipher =>
					cipher.encrypt(data)
				)
				return { ciphertext, senderKeyDistributionMessage }
			})
		},

		async getSenderKeyDistributionMessage({ group, meId }) {
			return withSenderKey(group, meId, createSenderKeyDistribution)
		},

		async hasSenderKey({ group, meId }) {
			const senderName = handleId(jidToSignalSenderKeyName(group, meId))
			const { [senderName]: key } = await auth.keys.get('sender-key', [senderName])
			return !!key
		},

		async getSessionInfo(jid) {
			const addr = addressId(jid)
			const serialized = await storage.loadSession(addr)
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
			await withSession(jid, (snapshot, address) =>
				processBundleWithSnapshot(snapshot, address, {
					registrationId: session.registrationId,
					identityKey: session.identityKey,
					preKey: session.preKey ? { keyId: session.preKey.keyId, publicKey: session.preKey.publicKey } : undefined,
					signedPreKey: {
						keyId: session.signedPreKey.keyId,
						publicKey: session.signedPreKey.publicKey,
						signature: session.signedPreKey.signature
					}
				})
			)
		},

		jidToSignalProtocolAddress(jid) {
			return addressId(jid)
		},

		// Optimized direct access to LID mapping store
		lidMapping,

		async validateSession(jid: string) {
			try {
				const serialized = await storage.loadSession(addressId(jid))

				if (!serialized) {
					return { exists: false, reason: 'no session' }
				}

				const record = SessionRecord.deserialize(serialized)
				try {
					return record.haveOpenSession() ? { exists: true } : { exists: false, reason: 'no open session' }
				} finally {
					record.free()
				}
			} catch (error) {
				return { exists: false, reason: 'validation error' }
			}
		},

		async deleteSession(jids: string[]) {
			if (!jids.length) return

			// Convert JIDs to signal addresses, pre-resolve each to its wire id
			// so the lock and the actual session-row deletion target the SAME
			// storage record (PN → LID mapping is transparent inside
			// `signalStorage`, so without pre-resolution the lock could be on
			// the PN form while the delete lands on the LID form).
			const sessionUpdates: { [key: string]: null } = {}
			const sessionAddrs: string[] = []
			for (const jid of jids) {
				const addr = addressId(jid)
				const wireJid = await resolveLIDSignalAddress(addr)
				sessionUpdates[wireJid] = null
				sessionAddrs.push(wireJid)
			}

			return parsedKeys.transactWith({ records: sessionAddrs.map(id => ({ type: 'session', id })) }, async () => {
				await auth.keys.set({ session: sessionUpdates })
			})
		},

		close() {
			lidMapping.close()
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
			const devices = new Set(userDevices ?? (await devicesFromSessionIds(pn.user)) ?? ['0'])
			devices.add(String(pn.device ?? 0))
			const sessionIds: string[] = []
			const routes: { plain: string; hosted?: string; target: string }[] = []
			for (const device of devices) {
				const id = Number(device)
				if (!Number.isInteger(id) || id < 0 || id > 0xffff_ffff) continue

				const plain = `${pn.user}.${device}`
				const target = addressId(jidEncode(lid.user, id === 99 ? 'hosted.lid' : lid.server, id))
				// Device 99 historically used both a plain PN row and a hosted PN row.
				const hosted = id === 99 ? `${pn.user}_${WAJIDDomains.HOSTED}.${device}` : undefined
				routes.push({ plain, hosted, target })
				sessionIds.push(plain, target)
				if (hosted) sessionIds.push(hosted)
			}

			const records: RecordRef[] = sessionIds.map(id => ({ type: 'session', id }))
			records.push({ type: 'device-list', id: pn.user })
			return parsedKeys.transactWith({ records }, async () => {
				const sessions = await parsedKeys.get('session', sessionIds)
				const updates: SignalDataSet['session'] = {}
				let total = 0
				let migrated = 0

				for (const { plain, hosted, target } of routes) {
					const plainSession = sessions[plain]
					const hostedSession = hosted ? sessions[hosted] : undefined
					if (!plainSession && !hostedSession) continue
					total++

					// A live LID takes precedence. A live hosted PN takes precedence over its plain alias.
					if (updates[target] || hasOpenSession(sessions[target])) continue
					const source = hosted && hasOpenSession(hostedSession) ? hosted : plain
					const session = sessions[source]
					if (!session || (source === plain && !hasOpenSession(session))) continue

					updates[target] = isLegacySessionRecord(session) ? session : projectSessionForMigration(session, logger)
					updates[source] = null
					migrated++
				}

				if (migrated) await parsedKeys.set({ session: updates })
				return { migrated, skipped: total - migrated, total }
			})
		}
	}

	return repository
}

const jidToSignalProtocolAddress = (jid: string): ProtocolAddress => {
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

	return new ProtocolAddress(signalUser, finalDevice)
}

async function withWasmHandle<R extends { free(): void }, T>(
	handle: R,
	run: (handle: R) => T | Promise<T>
): Promise<T> {
	try {
		return await run(handle)
	} finally {
		handle.free()
	}
}

function handleId(handle: ProtocolAddress | SenderKeyName): string {
	try {
		return handle.toString()
	} finally {
		handle.free()
	}
}

const addressId = (jid: string): string => handleId(jidToSignalProtocolAddress(jid))

const jidToSignalSenderKeyName = (group: string, jid: string): SenderKeyName => {
	const address = jidToSignalProtocolAddress(jid)
	try {
		return new SenderKeyName(group, address)
	} finally {
		address.free()
	}
}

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

function signalStorage(
	{ creds, keys }: SignalAuthState,
	lidMapping: LIDMappingStore
): SignalStorage & {
	loadSession(id: string): Promise<Uint8Array | null>
} {
	return {
		loadSession: async (id: string) => {
			try {
				const wireJid = await resolveSignalAddressId(id, lidMapping)
				const { [wireJid]: sess } = await keys.get('session', [wireJid])
				if (!sess) {
					return null
				}

				if (isLegacySessionRecord(sess)) {
					if (!hasOpenLegacySession(sess)) {
						return null
					}

					return importLegacySessionRecordV1(
						toTypedRecord(sess),
						{ identityKey: generateSignalPubKey(creds.signedIdentityKey.public), registrationId: creds.registrationId },
						legacySkippedKeyLimit(sess)
					)
				}

				return sess
			} catch (e) {
				return null
			}
		},
		loadSenderKey: async (keyId: string) => {
			const { [keyId]: key } = await keys.get('sender-key', [keyId])
			return key ? normalizeStoredSenderKey(key) : null
		},
		legacySenderKeyWrites: true,
		storeSenderKey: (keyId: string, keyBytes: Uint8Array) => keys.set({ 'sender-key': { [keyId]: keyBytes } })
	}
}
