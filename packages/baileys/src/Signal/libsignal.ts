// @ts-ignore
import * as libsignal from 'libsignal'
// @ts-ignore
import { PreKeyWhisperMessage } from 'libsignal/src/protobufs'
import { LRUCache } from 'lru-cache'
import type {
	LIDMapping,
	RecordRef,
	SignalAuthState,
	SignalKeyStoreWithRecordTransaction,
	SignalKeyStoreWithTransaction
} from '../Types'
import type { SignalRepositoryWithLIDStore } from '../Types/Signal'
import { generateSignalPubKey } from '../Utils'
import type { ILogger } from '../Utils/logger'
import {
	isHostedLidUser,
	isHostedPnUser,
	isLidUser,
	isPnUser,
	jidDecode,
	transferDevice,
	WAJIDDomains
} from '../WABinary'
import type { SenderKeyStore } from './Group/group_cipher'
import { SenderKeyName } from './Group/sender-key-name'
import { SenderKeyRecord } from './Group/sender-key-record'
import { GroupCipher, GroupSessionBuilder, SenderKeyDistributionMessage } from './Group'
import { LIDMappingStore } from './lid-mapping'

/**
 * Resolve a signal-protocol-address string (`user[_domainType].device`) to its
 * post-LID-mapping form. If `id` is already a LID/HOSTED_LID address, or no PN
 * mapping exists, it's returned unchanged.
 *
 * Lifted from `signalStorage()`'s closure (where it was hidden as a private
 * helper) so the repository methods can pre-resolve before acquiring locks —
 * otherwise `transactWith` would lock the raw PN id while
 * `loadSession`/`storeSession`/`saveIdentity` internally rewrite to the LID
 * form, letting two callers think they're touching different records when
 * they're actually mutating the same underlying storage row.
 */
async function resolveSignalAddressId(id: string, lidMapping: LIDMappingStore): Promise<string> {
	if (!id.includes('.')) return id

	const [deviceId, device] = id.split('.')
	const [user, domainType_] = deviceId!.split('_')
	const domainType = parseInt(domainType_ || '0')

	if (domainType === WAJIDDomains.LID || domainType === WAJIDDomains.HOSTED_LID) return id

	const pnJid = `${user!}${device !== '0' ? `:${device}` : ''}@${domainType === WAJIDDomains.HOSTED ? 'hosted' : 's.whatsapp.net'}`
	const lidForPN = await lidMapping.getLIDForPN(pnJid)
	if (lidForPN) {
		const lidAddr = jidToSignalProtocolAddress(lidForPN)
		return lidAddr.toString()
	}

	return id
}

/**
 * libsignal 6.0.0 passes whole session entries to console.info/console.warn when sessions
 * open and close. Its SessionEntry only redacts through a plain inspect() method, which
 * Node no longer calls, so the root, chain and private ratchet keys end up on stdout.
 * libsignal 6.0.1 fixes this; redact here too so installs still on 6.0.0 are covered.
 */
const redactLibsignalSessionEntries = () => {
	const inspectSymbol = Symbol.for('nodejs.util.inspect.custom')
	let entryPrototype: object | null | undefined
	try {
		entryPrototype = Object.getPrototypeOf((libsignal.SessionRecord as any).createEntry())
	} catch {
		// a libsignal without createEntry has its own logging; nothing to patch
		return
	}

	if (entryPrototype && !Object.prototype.hasOwnProperty.call(entryPrototype, inspectSymbol)) {
		Object.defineProperty(entryPrototype, inspectSymbol, {
			value(this: { toString(): string }) {
				return this.toString()
			},
			configurable: true,
			writable: true
		})
	}
}

redactLibsignalSessionEntries()

/** group (`123-456@g.us`, `120363...@g.us`) and broadcast (`status@broadcast`, `123@broadcast`) JIDs */
const SENDER_KEY_GROUP_ID = /^(?:\d+(?:-\d+)?@g\.us|(?:status|\d+)@broadcast)$/

/** Extract identity key from PreKeyWhisperMessage for identity change detection */
function extractIdentityFromPkmsg(ciphertext: Uint8Array): Uint8Array | undefined {
	try {
		if (!ciphertext || ciphertext.length < 2) {
			return undefined
		}

		// Version byte check (version 3)
		const version = ciphertext[0]!
		if ((version & 0xf) !== 3) {
			return undefined
		}

		// Parse protobuf (skip version byte)
		const preKeyProto = PreKeyWhisperMessage.decode(ciphertext.slice(1))
		if (preKeyProto.identityKey?.length === 33) {
			return new Uint8Array(preKeyProto.identityKey)
		}

		return undefined
	} catch {
		return undefined
	}
}

export function makeLibSignalRepository(
	auth: SignalAuthState,
	logger: ILogger,
	pnToLIDFunc?: (jids: string[]) => Promise<LIDMapping[] | undefined>
): SignalRepositoryWithLIDStore {
	const lidMapping = new LIDMappingStore(auth.keys as SignalKeyStoreWithTransaction, logger, pnToLIDFunc)
	const storage = signalStorage(auth, lidMapping)
	// Bound delegate so repository methods can pre-resolve before acquiring locks.
	const resolveLIDSignalAddress = (id: string) => resolveSignalAddressId(id, lidMapping)

	/**
	 * Build a per-call `signalStorage` instance whose resolver returns
	 * `wireJid` for `rawAddr` (and falls through to the standard `lidMapping`
	 * lookup for any other id libsignal might pass — e.g. the participant
	 * field on a sender-key operation, which is not the one we pre-resolved).
	 *
	 * This is what closes the TOCTOU on resolved-address divergence: the
	 * outer transactWith locks on `wireJid`, and every storage call libsignal
	 * makes inside that scope uses the SAME `wireJid` for the row it
	 * reads/writes — no independent re-resolution that could land on a
	 * different row if the mapping changed mid-flight.
	 */
	const pinResolutionForStorage = (rawAddr: string, wireJid: string) =>
		signalStorage(auth, lidMapping, async (id: string) => {
			if (id === rawAddr) return wireJid
			return resolveSignalAddressId(id, lidMapping)
		})

	// Baileys' `addTransactionCapability` returns a store with `transactWith`
	// implemented; narrow to the record-transaction variant so the internal
	// call sites don't have to null-check the (publicly optional) method.
	const parsedKeys = auth.keys as SignalKeyStoreWithRecordTransaction
	const migratedSessionCache = new LRUCache<string, true>({
		ttl: 3 * 24 * 60 * 60 * 1000, // 7 days
		ttlAutopurge: true,
		updateAgeOnGet: true
	})

	const ensureSenderKeyAndCreateSkdm = async (group: string, meId: string) => {
		const senderName = jidToSignalSenderKeyName(group, meId)
		const senderNameStr = senderName.toString()
		const { [senderNameStr]: senderKey } = await auth.keys.get('sender-key', [senderNameStr])
		if (!senderKey) {
			await storage.storeSenderKey(senderName, new SenderKeyRecord())
		}

		const skdm = await new GroupSessionBuilder(storage).create(senderName)
		return { senderName, skdm }
	}

	const repository: SignalRepositoryWithLIDStore = {
		decryptGroupMessage({ group, authorJid, msg }) {
			const senderName = jidToSignalSenderKeyName(group, authorJid)
			const cipher = new GroupCipher(storage, senderName)

			return parsedKeys.transactWith({ records: [{ type: 'sender-key', id: senderName.toString() }] }, async () => {
				return cipher.decrypt(msg)
			})
		},
		async processSenderKeyDistributionMessage({ item, authorJid }) {
			const builder = new GroupSessionBuilder(storage)
			if (!item.groupId) {
				throw new Error('Group ID is required for sender key distribution message')
			}

			// groupId comes from the sender and becomes part of a key store id (a file name in
			// useMultiFileAuthState), so only accept well-formed group and broadcast JIDs
			if (!SENDER_KEY_GROUP_ID.test(item.groupId)) {
				throw new Error('Invalid group ID in sender key distribution message')
			}

			const senderName = jidToSignalSenderKeyName(item.groupId, authorJid)
			const senderMsg = new SenderKeyDistributionMessage(
				null,
				null,
				null,
				null,
				item.axolotlSenderKeyDistributionMessage
			)
			const senderNameStr = senderName.toString()

			// The "ensure a SenderKeyRecord exists" check runs INSIDE the
			// per-record transactWith below. The previous pre-lock get + write
			// here was both redundant and unsafe: a concurrent
			// `processSenderKeyDistributionMessage` (or any other writer to the
			// same sender-key record) could commit a populated record between
			// our pre-lock read and our pre-lock write, which our write would
			// then clobber with an empty record. Removing it eliminates that
			// race window without changing observable behavior — the in-lock
			// re-check handles the first-time-seeing-this-sender case.
			return parsedKeys.transactWith({ records: [{ type: 'sender-key', id: senderNameStr }] }, async () => {
				const { [senderNameStr]: senderKey } = await auth.keys.get('sender-key', [senderNameStr])
				if (!senderKey) {
					await storage.storeSenderKey(senderName, new SenderKeyRecord())
				}

				await builder.process(senderName, senderMsg)
			})
		},
		async decryptMessage({ jid, type, ciphertext }) {
			const addr = jidToSignalProtocolAddress(jid)
			const addrStr = addr.toString()

			// Pre-resolve the wire id ONCE, then thread it through libsignal's
			// internal storage calls via a pinned `signalStorage` instance.
			// Without pinning, `storage.loadSession`/`storeSession`/`saveIdentity`
			// each independently re-resolve via `lidMapping` — if a mapping
			// change lands between our pre-resolve (for the lock) and any of
			// those internal calls, the actual row hit can drift away from
			// the locked record. Pinning makes the entire operation use
			// `wireJid` everywhere `addrStr` would appear.
			const wireJid = await resolveLIDSignalAddress(addrStr)
			const pinnedStorage = pinResolutionForStorage(addrStr, wireJid)
			const session = new libsignal.SessionCipher(pinnedStorage, addr)

			// H1 fix: pkmsg identity-key save runs INSIDE the per-jid transaction
			// scope, sharing the session+identity-key locks with the decrypt
			// itself. Previously the save happened before the transaction was
			// opened, so a concurrent send for the same jid could load the stale
			// session under its own meId-keyed lock and then commit it back over
			// the cleared one.
			const records: RecordRef[] = [{ type: 'session', id: wireJid }]
			if (type === 'pkmsg') {
				records.push({ type: 'identity-key', id: wireJid })
			}

			async function doDecrypt() {
				let result: Buffer
				switch (type) {
					case 'pkmsg':
						result = await session.decryptPreKeyWhisperMessage(ciphertext)
						break
					case 'msg':
						result = await session.decryptWhisperMessage(ciphertext)
						break
				}

				return result
			}

			return parsedKeys.transactWith({ records }, async () => {
				if (type === 'pkmsg') {
					const identityKey = extractIdentityFromPkmsg(ciphertext)
					if (identityKey) {
						const identityChanged = await pinnedStorage.saveIdentity(addrStr, identityKey)
						if (identityChanged) {
							logger.info({ jid, addr: addrStr }, 'identity key changed or new contact, session will be re-established')
						}
					}
				}

				return await doDecrypt()
			})
		},

		async encryptMessage({ jid, data }) {
			const addr = jidToSignalProtocolAddress(jid)
			const addrStr = addr.toString()
			// Pre-resolve + pin so libsignal's internal storage calls use the
			// same wire id we lock on (see decryptMessage for rationale).
			const wireJid = await resolveLIDSignalAddress(addrStr)
			const pinnedStorage = pinResolutionForStorage(addrStr, wireJid)
			const cipher = new libsignal.SessionCipher(pinnedStorage, addr)

			return parsedKeys.transactWith({ records: [{ type: 'session', id: wireJid }] }, async () => {
				const { type: sigType, body } = await cipher.encrypt(data)
				const type = sigType === 3 ? 'pkmsg' : 'msg'
				return { type, ciphertext: Buffer.from(body, 'binary') }
			})
		},

		async encryptGroupMessage({ group, meId, data }) {
			const senderName = jidToSignalSenderKeyName(group, meId)
			return parsedKeys.transactWith({ records: [{ type: 'sender-key', id: senderName.toString() }] }, async () => {
				const { skdm } = await ensureSenderKeyAndCreateSkdm(group, meId)
				const ciphertext = await new GroupCipher(storage, senderName).encrypt(data)
				return { ciphertext, senderKeyDistributionMessage: skdm.serialize() }
			})
		},

		async getSenderKeyDistributionMessage({ group, meId }) {
			const senderName = jidToSignalSenderKeyName(group, meId)
			return parsedKeys.transactWith({ records: [{ type: 'sender-key', id: senderName.toString() }] }, async () => {
				const { skdm } = await ensureSenderKeyAndCreateSkdm(group, meId)
				return skdm.serialize()
			})
		},

		async hasSenderKey({ group, meId }) {
			const senderName = jidToSignalSenderKeyName(group, meId).toString()
			const { [senderName]: key } = await auth.keys.get('sender-key', [senderName])
			return !!key
		},

		async getSessionInfo(jid) {
			const addr = jidToSignalProtocolAddress(jid).toString()
			const session = (await storage.loadSession(addr)) as {
				getOpenSession?: () => { indexInfo?: { baseKey?: Buffer }; registrationId?: number } | undefined
			} | null
			if (!session) {
				return null
			}

			const open = session.getOpenSession?.()
			const baseKey = open?.indexInfo?.baseKey
			const registrationId = open?.registrationId
			if (!baseKey || typeof registrationId !== 'number') {
				return null
			}

			return { baseKey: new Uint8Array(baseKey), registrationId }
		},

		async injectE2ESession({ jid, session }) {
			logger.trace({ jid }, 'injecting E2EE session')
			const addr = jidToSignalProtocolAddress(jid)
			const addrStr = addr.toString()
			// Pre-resolve + pin so libsignal's internal storage calls use the
			// same wire id we lock on (see decryptMessage for rationale).
			const wireJid = await resolveLIDSignalAddress(addrStr)
			const pinnedStorage = pinResolutionForStorage(addrStr, wireJid)
			const cipher = new libsignal.SessionBuilder(pinnedStorage, addr)
			return parsedKeys.transactWith({ records: [{ type: 'session', id: wireJid }] }, async () => {
				// libsignal runtime accepts an absent prekey (initOutgoing checks `device.preKey && ...`)
				// but the bundled .d.ts marks it required.
				await cipher.initOutgoing(session as unknown as Parameters<typeof cipher.initOutgoing>[0])
			})
		},
		jidToSignalProtocolAddress(jid) {
			return jidToSignalProtocolAddress(jid).toString()
		},

		// Optimized direct access to LID mapping store
		lidMapping,

		async validateSession(jid: string) {
			try {
				const addr = jidToSignalProtocolAddress(jid)
				const session = await storage.loadSession(addr.toString())

				if (!session) {
					return { exists: false, reason: 'no session' }
				}

				if (!session.haveOpenSession()) {
					return { exists: false, reason: 'no open session' }
				}

				return { exists: true }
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
				const addr = jidToSignalProtocolAddress(jid).toString()
				const wireJid = await resolveLIDSignalAddress(addr)
				sessionUpdates[wireJid] = null
				sessionAddrs.push(wireJid)
			}

			// H4 fix: lock by the actual session record ids instead of a synthetic
			// `delete-N-sessions` key. Now serializes against concurrent
			// encrypt/decrypt transactions for any of these jids.
			return parsedKeys.transactWith({ records: sessionAddrs.map(id => ({ type: 'session', id })) }, async () => {
				await auth.keys.set({ session: sessionUpdates })
			})
		},

		close() {
			migratedSessionCache.clear()
			lidMapping.close()
		},

		async migrateSession(
			fromJid: string,
			toJid: string
		): Promise<{ migrated: number; skipped: number; total: number }> {
			// TODO: use usync to handle this entire mess
			if (!fromJid || (!isLidUser(toJid) && !isHostedLidUser(toJid))) return { migrated: 0, skipped: 0, total: 0 }

			// Only support PN to LID migration
			if (!isPnUser(fromJid) && !isHostedPnUser(fromJid)) {
				return { migrated: 0, skipped: 0, total: 1 }
			}

			const { user } = jidDecode(fromJid)!

			logger.debug({ fromJid }, 'bulk device migration - loading all user devices')

			// Get user's device list from storage
			const { [user]: userDevices } = await parsedKeys.get('device-list', [user])
			if (!userDevices) {
				return { migrated: 0, skipped: 0, total: 0 }
			}

			const { device: fromDevice } = jidDecode(fromJid)!
			const fromDeviceStr = fromDevice?.toString() || '0'
			if (!userDevices.includes(fromDeviceStr)) {
				userDevices.push(fromDeviceStr)
			}

			// Filter out cached devices before database fetch
			const uncachedDevices = userDevices.filter(device => {
				const deviceKey = `${user}.${device}`
				return !migratedSessionCache.has(deviceKey)
			})

			// Bulk check session existence only for uncached devices
			const deviceSessionKeys = uncachedDevices.map(device => `${user}.${device}`)
			const existingSessions = await parsedKeys.get('session', deviceSessionKeys)

			// Step 3: Convert existing sessions to JIDs (only migrate sessions that exist)
			const deviceJids: string[] = []
			for (const [sessionKey, sessionData] of Object.entries(existingSessions)) {
				if (sessionData) {
					// Session exists in storage
					const deviceStr = sessionKey.split('.')[1]
					if (!deviceStr) continue
					const deviceNum = parseInt(deviceStr)
					let jid = deviceNum === 0 ? `${user}@s.whatsapp.net` : `${user}:${deviceNum}@s.whatsapp.net`
					if (deviceNum === 99) {
						jid = `${user}:99@hosted`
					}

					deviceJids.push(jid)
				}
			}

			logger.debug(
				{
					fromJid,
					totalDevices: userDevices.length,
					devicesWithSessions: deviceJids.length,
					devices: deviceJids
				},
				'bulk device migration complete - all user devices processed'
			)

			// Prepare migration operations with addressing metadata up-front so
			// we can build a precise lock scope before entering the critical
			// section (H4 fix: lock the actual session record ids + the
			// device-list record, instead of a synthetic `migrate-N-...` key).
			type MigrationOp = {
				fromJid: string
				toJid: string
				pnUser: string
				lidUser: string
				deviceId: number
				fromAddr: libsignal.ProtocolAddress
				toAddr: libsignal.ProtocolAddress
			}

			const migrationOps: MigrationOp[] = deviceJids.map(jid => {
				const lidWithDevice = transferDevice(jid, toJid)
				const fromDecoded = jidDecode(jid)!
				const toDecoded = jidDecode(lidWithDevice)!

				return {
					fromJid: jid,
					toJid: lidWithDevice,
					pnUser: fromDecoded.user,
					lidUser: toDecoded.user,
					deviceId: fromDecoded.device || 0,
					fromAddr: jidToSignalProtocolAddress(jid),
					toAddr: jidToSignalProtocolAddress(lidWithDevice)
				}
			})

			const sessionRecords: RecordRef[] = []
			for (const op of migrationOps) {
				sessionRecords.push({ type: 'session', id: op.fromAddr.toString() })
				sessionRecords.push({ type: 'session', id: op.toAddr.toString() })
			}

			return parsedKeys.transactWith(
				{
					records: [{ type: 'device-list', id: user }, ...sessionRecords]
				},
				async (): Promise<{ migrated: number; skipped: number; total: number }> => {
					const totalOps = migrationOps.length
					let migratedCount = 0

					// Bulk fetch PN sessions - already exist (verified during device discovery)
					const pnAddrStrings = Array.from(new Set(migrationOps.map(op => op.fromAddr.toString())))
					const pnSessions = await parsedKeys.get('session', pnAddrStrings)

					// Prepare bulk session updates (PN → LID migration + deletion)
					const sessionUpdates: { [key: string]: Uint8Array | null } = {}

					for (const op of migrationOps) {
						const pnAddrStr = op.fromAddr.toString()
						const lidAddrStr = op.toAddr.toString()

						const pnSession = pnSessions[pnAddrStr]
						if (pnSession) {
							// Session exists (guaranteed from device discovery)
							const fromSession = libsignal.SessionRecord.deserialize(pnSession)
							if (fromSession.haveOpenSession()) {
								// Queue for bulk update: copy to LID, delete from PN
								sessionUpdates[lidAddrStr] = fromSession.serialize()
								sessionUpdates[pnAddrStr] = null

								migratedCount++
							}
						}
					}

					// Single bulk session update for all migrations
					if (Object.keys(sessionUpdates).length > 0) {
						await parsedKeys.set({ session: sessionUpdates })
						logger.debug({ migratedSessions: migratedCount }, 'bulk session migration complete')

						// Cache device-level migrations
						for (const op of migrationOps) {
							if (sessionUpdates[op.toAddr.toString()]) {
								const deviceKey = `${op.pnUser}.${op.deviceId}`
								migratedSessionCache.set(deviceKey, true)
							}
						}
					}

					const skippedCount = totalOps - migratedCount
					return { migrated: migratedCount, skipped: skippedCount, total: totalOps }
				}
			)
		}
	}

	return repository
}

const jidToSignalProtocolAddress = (jid: string): libsignal.ProtocolAddress => {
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

	return new libsignal.ProtocolAddress(signalUser, finalDevice)
}

const jidToSignalSenderKeyName = (group: string, user: string): SenderKeyName => {
	return new SenderKeyName(group, jidToSignalProtocolAddress(user))
}

function signalStorage(
	{ creds, keys }: SignalAuthState,
	lidMapping: LIDMappingStore,
	/**
	 * Optional pinned-resolution override. When the repository methods
	 * pre-resolve `addrStr → wireJid` to scope a `transactWith` lock, they
	 * pass a per-call `signalStorage` instance with `pinnedResolver` set so
	 * libsignal's internal storage calls don't independently re-resolve
	 * (which would TOCTOU against a mid-flight LID mapping change — see
	 * Stage 3 round 2 commit). The function receives the same raw `id`
	 * libsignal would pass and returns the wire form to use, bypassing
	 * any consult of `lidMapping`.
	 */
	pinnedResolver?: (id: string) => Promise<string>
): SenderKeyStore &
	libsignal.SignalStorage & {
		loadIdentityKey(id: string): Promise<Uint8Array | undefined>
		saveIdentity(id: string, identityKey: Uint8Array): Promise<boolean>
	} {
	const resolveLIDSignalAddress = pinnedResolver ?? ((id: string) => resolveSignalAddressId(id, lidMapping))

	return {
		loadSession: async (id: string) => {
			try {
				const wireJid = await resolveLIDSignalAddress(id)
				const { [wireJid]: sess } = await keys.get('session', [wireJid])

				if (sess) {
					return libsignal.SessionRecord.deserialize(sess)
				}
			} catch (e) {
				return null
			}

			return null
		},
		storeSession: async (id: string, session: libsignal.SessionRecord) => {
			const wireJid = await resolveLIDSignalAddress(id)
			await keys.set({ session: { [wireJid]: session.serialize() } })
		},
		isTrustedIdentity: () => {
			return true // TOFU - Trust on First Use (same as WhatsApp Web)
		},
		loadIdentityKey: async (id: string) => {
			const wireJid = await resolveLIDSignalAddress(id)
			const { [wireJid]: key } = await keys.get('identity-key', [wireJid])
			return key || undefined
		},
		saveIdentity: async (id: string, identityKey: Uint8Array): Promise<boolean> => {
			const wireJid = await resolveLIDSignalAddress(id)

			// H3 fix: the read-then-write sequence and the cross-type
			// session+identity-key write run inside a single transactWith. The
			// commit lands as ONE state.set covering both types — readers can
			// no longer observe `session=null` paired with the OLD identity-key.
			const txKeys = keys as SignalKeyStoreWithRecordTransaction
			return txKeys.transactWith(
				{
					records: [
						{ type: 'identity-key', id: wireJid },
						{ type: 'session', id: wireJid }
					]
				},
				async () => {
					const { [wireJid]: existingKey } = await txKeys.get('identity-key', [wireJid])

					const keysMatch =
						existingKey?.length === identityKey.length && existingKey.every((byte, i) => byte === identityKey[i])

					if (existingKey && !keysMatch) {
						// Identity changed — clear session and update key atomically.
						await txKeys.set({
							session: { [wireJid]: null },
							'identity-key': { [wireJid]: identityKey }
						})
						return true
					}

					if (!existingKey) {
						// New contact - Trust on First Use (TOFU)
						await txKeys.set({ 'identity-key': { [wireJid]: identityKey } })
						return true
					}

					return false
				}
			)
		},
		loadPreKey: async (id: number | string) => {
			const keyId = id.toString()
			const { [keyId]: key } = await keys.get('pre-key', [keyId])
			if (key) {
				return {
					privKey: Buffer.from(key.private),
					pubKey: Buffer.from(key.public)
				}
			}
		},
		removePreKey: (id: number) => keys.set({ 'pre-key': { [id]: null } }),
		loadSignedPreKey: () => {
			const key = creds.signedPreKey
			return {
				privKey: Buffer.from(key.keyPair.private),
				pubKey: Buffer.from(key.keyPair.public)
			}
		},
		loadSenderKey: async (senderKeyName: SenderKeyName) => {
			const keyId = senderKeyName.toString()
			const { [keyId]: key } = await keys.get('sender-key', [keyId])
			if (key) {
				return SenderKeyRecord.deserialize(key)
			}

			return new SenderKeyRecord()
		},
		storeSenderKey: async (senderKeyName: SenderKeyName, key: SenderKeyRecord) => {
			const keyId = senderKeyName.toString()
			const serialized = JSON.stringify(key.serialize())
			await keys.set({ 'sender-key': { [keyId]: Buffer.from(serialized, 'utf-8') } })
		},
		getOurRegistrationId: () => creds.registrationId,
		getOurIdentity: () => {
			const { signedIdentityKey } = creds
			return {
				privKey: Buffer.from(signedIdentityKey.private),
				pubKey: Buffer.from(generateSignalPubKey(signedIdentityKey.public))
			}
		}
	}
}
