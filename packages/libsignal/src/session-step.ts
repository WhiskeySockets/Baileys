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
// The core keeps this many in a chain without a limit of its own in the row.
const MAX_SKIPPED_KEYS = 2000

/** Base64 as the core writes it. Other spellings are left to the codec. */
const isPublicKey = (value: unknown): value is string =>
	typeof value === 'string' && /^B[Q-Za-f][A-Za-z0-9+/]{42}$/.test(value)
const isSecret = (value: unknown): value is string =>
	typeof value === 'string' && /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/.test(value)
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
	(has(pending, PENDING) || (has(pending, PENDING_ONE_TIME) && isCount(pending.preKeyId))) &&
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

type Entry = Required<Omit<LegacyEntryJson, 'pendingPreKey'>> & Pick<LegacyEntryJson, 'pendingPreKey'> & {
	indexInfo: Required<Info>
	currentRatchet: { ephemeralKeyPair: { pubKey: string; privKey: string }; previousCounter: number; rootKey: string }
	_chains: Record<string, LegacyChainJson & { chainKey: { counter: number; key: string } }>
}

/** A routing hint only. The core decodes the whole message and checks the other chains too. */
const ratchetHint = (payload: Uint8Array) =>
	payload.length >= 36 && payload[1] === 10 && payload[2] === 33 && payload[3] === 5
		? Buffer.from(payload.buffer, payload.byteOffset + 3, 33).toString('base64')
		: undefined

/** The core promotes a successful archive and keeps the others in their relative order. */
const promote = (sessions: NonNullable<LegacySessionRecord['_sessions']>, ranked: Entry[], rank: number) => {
	for (let i = rank + 1; i < ranked.length; i++) {
		const entry = ranked[i]!
		const indexInfo = { ...entry.indexInfo, closed: i - 1, used: i - 1 }
		sessions[indexInfo.baseKey] = { ...entry, indexInfo }
	}
}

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
): { output: Uint8Array; row: LegacySessionRecord } | undefined {
	// The snapshot reader also accepts byte arrays and raw identity buffers.
	if (!advanceSession || !ArrayBuffer.isView(peerIdentity) || !ArrayBuffer.isView(payload)) return
	if (!has(row, ROW) || row.version !== 'v1') return
	if (!isCount(local.registrationId) || local.identityKeyPair.private?.length !== 32) return
	const entries = Object.entries(row._sessions ?? {}) as [string, LegacyEntryJson | undefined][]
	if (!entries.length || entries.length > MAX_ARCHIVES + 1) return
	const ranked: Entry[] = []
	for (const [id, entry] of entries) {
		const closed = entry?.indexInfo?.closed
		const rank = closed === -1 ? entries.length : (closed ?? 0)
		if (ranked[rank] || rank > entries.length || !isPlain(id, entry, rank)) return
		ranked[rank] = entry
	}

	const open = ranked[entries.length]
	if (!open || open.indexInfo.closed !== -1 || open.pendingPreKey) return
	const identity = Buffer.from(peerIdentity.buffer, peerIdentity.byteOffset, peerIdentity.byteLength).toString('base64')
	let hint: string | undefined
	let failure: string | undefined
	for (let rank = entries.length; rank > 0; rank--) {
		const session = ranked[rank]!
		const { registrationId, currentRatchet: ratchet, indexInfo, _chains: chains } = session
		if (identity !== indexInfo.remoteIdentityKey || session.pendingPreKey) return
		const names = Object.keys(chains)
		const ours = names[0]!
		if (!sending && names.length > 2) hint ??= ratchetHint(payload)
		const theirs = hint && names.indexOf(hint, 1) !== -1 ? hint : names[names.length - 1]!
		const receiving = chains[theirs]!
		let result: ReturnType<AdvanceSession>
		try {
			result = advanceSession(
				sending,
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
				sending || names.length === 2 ? [] : names.filter((name, i) => i && name !== theirs),
				payload,
				sending ? undefined : receiving.messageKeys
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
		const sessions = { ...row._sessions }
		if (rank !== entries.length) promote(sessions, ranked, rank)
		const updated: LegacyEntryJson = {
			registrationId,
			currentRatchet: { ephemeralKeyPair: { pubKey, privKey }, lastRemoteEphemeralKey, previousCounter, rootKey },
			indexInfo: rank === entries.length ? indexInfo : { ...indexInfo, closed: -1, used: entries.length },
			_chains: next
		}
		sessions[indexInfo.baseKey] = updated
		return { output, row: { _sessions: sessions, version: 'v1' } }
	}

	if (failure) throw fromCoreError(failure)
}
