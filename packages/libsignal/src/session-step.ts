import * as core from 'baileys-core'
import { fromCoreError } from './errors.js'
import type { LegacySessionRecord } from './legacy-session.js'
import type { LegacyChainJson, LegacyEntryJson } from './legacy-session-codec.js'
import type { LocalIdentity } from './store.js'

type Keys = [root: string, privKey: string, pubKey: string, ours: string, lastRemote: string, theirs: string]
type Counters = [previous: number, ours: number, theirs: number]
type AdvanceSession = (
	sending: boolean,
	localIdentity: Uint8Array,
	peerIdentity: Uint8Array,
	keys: string[],
	counters: number[],
	older: string[],
	payload: Uint8Array,
	skipped?: Record<string, string>
) => [output: Uint8Array, keys: Keys, counters: Counters, skipped?: number | string[]] | [error: string] | undefined

// Older releases of baileys-core don't have it.
const { advanceSession } = core as { advanceSession?: AdvanceSession }

const MAX_RECEIVER_CHAINS = 5
const MAX_ARCHIVES = 40
const LAST_COUNTER = 0xffff_fffd
const MAX_SIGNED_KEY_ID = 0x7fff_ffff
// The core keeps this many in a chain without a limit of its own in the row.
const MAX_SKIPPED_KEYS = 2000

// Characters of the base64 that the core writes. A table is faster here than a regex:
// bit 1 = valid base64 char ([A-Za-z0-9+/]), bit 2 = valid 2nd char of 33-byte 0x05 public key ([Q-Za-f]),
// bit 4 = valid 43rd char of 32-byte padded base64 ([AEIMQUYcgkosw048]).
const B64 = new Uint8Array(128)
for (let c = 65; c <= 90; c++) B64[c] = 1
for (let c = 97; c <= 122; c++) B64[c] = 1
for (let c = 48; c <= 57; c++) B64[c] = 1
B64[43] = 1
B64[47] = 1
for (let c = 81; c <= 90; c++) B64[c]! |= 2
for (let c = 97; c <= 102; c++) B64[c]! |= 2
for (const ch of 'AEIMQUYcgkosw048') B64[ch.charCodeAt(0)]! |= 4

/** Base64 as the core writes it. Other spellings are left to the codec. */
const isPublicKey = (value: unknown): value is string => {
	if (typeof value !== 'string' || value.length !== 44 || value.charCodeAt(0) !== 66) return false
	const c1 = value.charCodeAt(1)
	if (c1 >= 128 || !(B64[c1]! & 2)) return false
	for (let i = 2; i < 44; i++) {
		const c = value.charCodeAt(i)
		if (c >= 128 || !(B64[c]! & 1)) return false
	}

	return true
}

const isSecret = (value: unknown): value is string => {
	if (typeof value !== 'string' || value.length !== 44 || value.charCodeAt(43) !== 61) return false
	const c42 = value.charCodeAt(42)
	if (c42 >= 128 || !(B64[c42]! & 4)) return false
	for (let i = 0; i < 42; i++) {
		const c = value.charCodeAt(i)
		if (c >= 128 || !(B64[c]! & 1)) return false
	}

	return true
}

const isCount = (value: unknown, from = 0): value is number =>
	typeof value === 'number' && Number.isInteger(value) && value >= from && value <= LAST_COUNTER

/** Whether `value` has these fields, in the order the codec writes them. It drops all others. */
const has = <T extends object>(value: T | undefined, fields: readonly (keyof T)[]): value is Required<T> => {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
	let i = 0
	for (const field in value) if (field !== fields[i++]) return false
	return i === fields.length
}

type Info = NonNullable<LegacyEntryJson['indexInfo']>
type Ratchet = NonNullable<LegacyEntryJson['currentRatchet']>
const ROW = ['_sessions', 'version'] as const
const ENTRY = ['registrationId', 'currentRatchet', 'indexInfo', '_chains'] as const
const UNANSWERED = [...ENTRY, 'pendingPreKey'] as const
const PENDING = ['signedKeyId', 'baseKey'] as const
const PENDING_ONE_TIME = ['preKeyId', ...PENDING] as const
const INFO = ['baseKey', 'baseKeyType', 'closed', 'used', 'created', 'remoteIdentityKey'] as const
const RATCHET = ['ephemeralKeyPair', 'lastRemoteEphemeralKey', 'previousCounter', 'rootKey'] as const
const KEY_PAIR = ['pubKey', 'privKey'] as const
const CHAIN = ['chainKey', 'chainType', 'messageKeys'] as const
const CHAIN_KEY = ['counter', 'key'] as const

/** The keys of messages that a later one overtook, all from before `next`. */
const isSkipped = (keys: LegacyChainJson['messageKeys'], next: number) => {
	if (typeof keys !== 'object' || keys === null || Array.isArray(keys)) return false
	let count = 0
	for (const index in keys) {
		if (!Object.hasOwn(keys, index) || ++count > MAX_SKIPPED_KEYS) return false
		const i = +index
		if (String(i) !== index || !isCount(i) || i >= next || !isSecret(keys[index])) return false
	}

	return true
}

const isChain = (chain: LegacyChainJson | undefined, role: number) =>
	has(chain, CHAIN) &&
	chain.chainType === role &&
	has(chain.chainKey, CHAIN_KEY) &&
	isCount(chain.chainKey.counter, -1) &&
	isSecret(chain.chainKey.key) &&
	(role === 1 ? has(chain.messageKeys, []) : isSkipped(chain.messageKeys, chain.chainKey.counter + 1))

const isPending = (pending: LegacyEntryJson['pendingPreKey'], id: string) =>
	(has(pending, PENDING) ||
		// Without a one-time key the codec leaves the field undefined, until the row was saved as JSON.
		(has(pending, PENDING_ONE_TIME) && (pending.preKeyId === undefined || isCount(pending.preKeyId)))) &&
	pending.baseKey === id &&
	isCount(pending.signedKeyId)

const isInfo = (info: Info | undefined, id: string, rank: number, type: number) =>
	has(info, INFO) &&
	info.baseKey === id &&
	info.baseKeyType === type &&
	info.used === rank &&
	info.created === 0 &&
	isPublicKey(info.remoteIdentityKey)

const isRatchet = (ratchet: Ratchet | undefined, chains: string[]) =>
	has(ratchet, RATCHET) &&
	has(ratchet.ephemeralKeyPair, KEY_PAIR) &&
	ratchet.ephemeralKeyPair.pubKey === chains[0] &&
	isSecret(ratchet.ephemeralKeyPair.privKey) &&
	ratchet.lastRemoteEphemeralKey === chains[chains.length - 1] &&
	isCount(ratchet.previousCounter) &&
	isSecret(ratchet.rootKey)

/** Whether the core wrote this session, as number `rank` from the oldest. */
const isPlain = (id: string, entry: LegacyEntryJson | undefined, rank: number): entry is Entry => {
	const answered = has(entry, ENTRY)
	if (!answered && !(has(entry, UNANSWERED) && isPending(entry.pendingPreKey, id))) return false
	const chains = Object.keys(entry._chains ?? {})
	return (
		isPublicKey(id) &&
		isCount(rank, 1) &&
		isCount(entry.registrationId) &&
		isInfo(entry.indexInfo, id, rank, answered ? 2 : 1) &&
		isRatchet(entry.currentRatchet, chains) &&
		chains.length > 1 &&
		chains.length <= 1 + MAX_RECEIVER_CHAINS &&
		chains.every((name, i) => isPublicKey(name) && isChain(entry._chains[name], i ? 2 : 1))
	)
}

type Entry = Required<Omit<LegacyEntryJson, 'pendingPreKey'>> & {
	pendingPreKey?: { preKeyId?: number; signedKeyId: number; baseKey: string }
	indexInfo: Required<Info>
	currentRatchet: {
		ephemeralKeyPair: { pubKey: string; privKey: string }
		lastRemoteEphemeralKey: string
		previousCounter: number
		rootKey: string
	}
	_chains: Record<string, LegacyChainJson & { chainKey: { counter: number; key: string } }>
}

/** Base64 without touching `bytes.buffer`, which in JSC materializes a lasting ArrayBuffer on small Uint8Arrays. */
const toBase64 = (bytes: Uint8Array) =>
	Buffer.isBuffer(bytes)
		? bytes.toString('base64')
		: typeof (bytes as Uint8Array & { toBase64?: () => string }).toBase64 === 'function'
			? (bytes as Uint8Array & { toBase64: () => string }).toBase64()
			: Buffer.from(bytes).toString('base64')

/** A routing hint only. The core decodes the whole message and checks the other chains too. */
const ratchetHint = (payload: Uint8Array) =>
	payload.length >= 36 && payload[1] === 10 && payload[2] === 33 && payload[3] === 5
		? (Buffer.isBuffer(payload) ? payload : Buffer.from(payload)).toString('base64', 3, 36)
		: undefined

/** The core promotes a successful archive and keeps the others in their relative order. */
const promote = (sessions: NonNullable<LegacySessionRecord['_sessions']>, ranked: Entry[], rank: number) => {
	for (let i = rank + 1; i < ranked.length; i++) {
		const entry = ranked[i]!
		const indexInfo = { ...entry.indexInfo, closed: i - 1, used: i - 1 }
		sessions[indexInfo.baseKey] = { ...entry, indexInfo }
	}
}

const isUint8Bytes = (value: unknown): value is Uint8Array =>
	value instanceof Uint8Array ||
	(ArrayBuffer.isView(value) && Object.prototype.toString.call(value) === '[object Uint8Array]')

/**
 * Runs only on the exact row shape the codec writes. Undefined leaves the
 * original row to the full operation. No candidate changes that row.
 */
export function stepSession(
	row: LegacySessionRecord,
	local: LocalIdentity,
	peerIdentity: Uint8Array | null | undefined,
	sending: boolean,
	payload: Uint8Array
): { output: Uint8Array; row: LegacySessionRecord; pkmsg?: true } | undefined {
	// Accept only Uint8Array and Buffer (including cross-realm); leave other views/arrays to the snapshot path.
	if (
		!advanceSession ||
		!isUint8Bytes(peerIdentity) ||
		!isUint8Bytes(payload) ||
		!isUint8Bytes(local.identityKeyPair.public) ||
		!isUint8Bytes(local.identityKeyPair.private)
	) {
		return
	}
	if (!has(row, ROW) || row.version !== 'v1') return
	if (!isCount(local.registrationId) || local.identityKeyPair.private?.length !== 32) return
	const sessionMap = row._sessions as Record<string, LegacyEntryJson | undefined> | undefined
	if (typeof sessionMap !== 'object' || sessionMap === null || Array.isArray(sessionMap)) return

	// Object.keys avoids for-in, which in JSC caches a JSPropertyNameEnumerator on each session's unique Structure.
	const ids = Object.keys(sessionMap)
	const count = ids.length
	if (count === 0 || count > MAX_ARCHIVES + 1) return

	let ranked: Entry[] | undefined
	let open: Entry
	if (count === 1) {
		const singleId = ids[0]!
		const singleEntry = sessionMap[singleId]
		if (
			(!sending && singleEntry?.indexInfo?.closed === -1 && singleEntry.pendingPreKey) ||
			singleEntry?.indexInfo?.closed !== -1 ||
			!isPlain(singleId, singleEntry, 1)
		) {
			return
		}

		open = singleEntry
	} else {
		ranked = []
		for (let i = 0; i < count; i++) {
			const id = ids[i]!
			const entry = sessionMap[id]
			if (!sending && entry?.indexInfo?.closed === -1 && entry.pendingPreKey) return
			const closed = entry?.indexInfo?.closed
			const rank = closed === -1 ? count : (closed ?? 0)
			if (ranked[rank] || rank > count || !isPlain(id, entry, rank)) return
			ranked[rank] = entry
		}

		const top = ranked[count]
		if (!top || top.indexInfo.closed !== -1) return
		open = top
	}

	const identity = toBase64(peerIdentity)
	if (sending) {
		const { registrationId, currentRatchet: ratchet, indexInfo, _chains: chains, pendingPreKey } = open
		if (identity !== indexInfo.remoteIdentityKey) return
		if (pendingPreKey && pendingPreKey.signedKeyId > MAX_SIGNED_KEY_ID) return
		const ours = ratchet.ephemeralKeyPair.pubKey
		const ourChain = chains[ours]!
		const theirs = ratchet.lastRemoteEphemeralKey
		const theirChain = chains[theirs]!
		const keys = [
			ratchet.rootKey,
			ratchet.ephemeralKeyPair.privKey,
			ours,
			ourChain.chainKey.key,
			theirs,
			theirChain.chainKey.key
		]
		const counters = [ratchet.previousCounter, ourChain.chainKey.counter + 1, theirChain.chainKey.counter + 1]
		if (pendingPreKey) {
			keys.push(pendingPreKey.baseKey)
			counters.push(local.registrationId, pendingPreKey.signedKeyId, pendingPreKey.preKeyId ?? -1)
		}

		let result: ReturnType<AdvanceSession>
		try {
			result = advanceSession(true, local.identityKeyPair.public, peerIdentity, keys, counters, [], payload)
		} catch {
			return
		}

		if (!result || result.length === 1) return
		const [output, nextKeys, [previousCounter, ourIndex]] = result
		const [rootKey, privKey, pubKey, ourKey] = nextKeys
		const next: Record<string, LegacyChainJson> = {
			...chains,
			[pubKey]: { chainKey: { counter: ourIndex - 1, key: ourKey }, chainType: 1, messageKeys: {} }
		}
		const updated: LegacyEntryJson = pendingPreKey
			? {
					registrationId,
					currentRatchet: {
						ephemeralKeyPair: { pubKey, privKey },
						lastRemoteEphemeralKey: ratchet.lastRemoteEphemeralKey,
						previousCounter,
						rootKey
					},
					indexInfo,
					_chains: next,
					pendingPreKey
				}
			: {
					registrationId,
					currentRatchet: {
						ephemeralKeyPair: { pubKey, privKey },
						lastRemoteEphemeralKey: ratchet.lastRemoteEphemeralKey,
						previousCounter,
						rootKey
					},
					indexInfo,
					_chains: next
				}
		const sessions = count === 1 ? { [indexInfo.baseKey]: updated } : { ...sessionMap, [indexInfo.baseKey]: updated }
		return pendingPreKey
			? { output, row: { _sessions: sessions, version: 'v1' }, pkmsg: true }
			: { output, row: { _sessions: sessions, version: 'v1' } }
	}

	if (open.pendingPreKey) return
	let hint: string | undefined
	let failure: string | undefined
	for (let rank = count; rank > 0; rank--) {
		const session = ranked ? ranked[rank]! : open
		const { registrationId, currentRatchet: ratchet, indexInfo, _chains: chains } = session
		if (identity !== indexInfo.remoteIdentityKey || session.pendingPreKey) return
		const names = Object.keys(chains)
		const ours = names[0]!
		if (names.length > 2) hint ??= ratchetHint(payload)
		const theirs = hint && names.indexOf(hint, 1) !== -1 ? hint : names[names.length - 1]!
		const receiving = chains[theirs]!
		let result: ReturnType<AdvanceSession>
		try {
			result = advanceSession(
				false,
				local.identityKeyPair.public,
				peerIdentity,
				[
					ratchet.rootKey,
					ratchet.ephemeralKeyPair.privKey,
					ours,
					chains[ours]!.chainKey.key,
					theirs,
					receiving.chainKey.key
				],
				[ratchet.previousCounter, chains[ours]!.chainKey.counter + 1, receiving.chainKey.counter + 1],
				names.length === 2 ? [] : names.filter((name, i) => i && name !== theirs),
				payload,
				receiving.messageKeys
			)
		} catch {
			return
		}

		if (!result) return
		if (result.length === 1) {
			if (result[0].startsWith('decryptWhisper: invalid message:')) throw fromCoreError(result[0])
			// As in Engine.decrypt_previous, a known replay wins over a failed MAC.
			if (!failure || result[0].includes('DuplicatedMessage(')) failure = result[0]
			continue
		}

		const [output, keys, [previousCounter, ourIndex, theirIndex], skipped] = result
		const [rootKey, privKey, pubKey, ourKey, remote, theirKey] = keys
		let messageKeys = remote === theirs ? (receiving.messageKeys ?? {}) : {}
		if (skipped !== undefined) {
			messageKeys = { ...messageKeys }
			if (typeof skipped === 'number') delete messageKeys[skipped]
			else {
				let i = theirIndex - 1 - skipped.length
				for (const seed of skipped) messageKeys[i++] = seed
			}
		}

		const next: Record<string, LegacyChainJson> = {
			[pubKey]: { chainKey: { counter: ourIndex - 1, key: ourKey }, chainType: 1, messageKeys: {} }
		}
		const changed = remote !== theirs
		const start = changed && names.length > MAX_RECEIVER_CHAINS ? 2 : 1
		for (let i = start; i < names.length; i++) next[names[i]!] = chains[names[i]!]!
		next[remote] = { chainKey: { counter: theirIndex - 1, key: theirKey }, chainType: 2, messageKeys }
		const lastRemoteEphemeralKey = changed ? remote : ratchet.lastRemoteEphemeralKey
		const updated: LegacyEntryJson = {
			registrationId,
			currentRatchet: { ephemeralKeyPair: { pubKey, privKey }, lastRemoteEphemeralKey, previousCounter, rootKey },
			indexInfo: rank === count ? indexInfo : { ...indexInfo, closed: -1, used: count },
			_chains: next
		}
		const sessions = count === 1 ? { [indexInfo.baseKey]: updated } : { ...sessionMap }
		if (ranked && rank !== count) promote(sessions, ranked, rank)
		sessions[indexInfo.baseKey] = updated
		return { output, row: { _sessions: sessions, version: 'v1' } }
	}

	if (failure) throw fromCoreError(failure)
}
