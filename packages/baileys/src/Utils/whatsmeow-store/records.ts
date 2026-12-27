import { Boom } from '@hapi/boom'
import { createHmac, hkdfSync } from 'crypto'
import { bytesField, readFields, varintField, type WireField } from '../proto-wire'

/**
 * Converts Signal records between the core's native protobuf bytes and the JSON
 * that whatsmeow's Go libsignal stores. The JSON shape, the derivation of
 * skipped keys and the stand-in for closed chains follow
 * https://github.com/vinikjkkj/wa-store-migrate (MIT, Copyright (c) 2026
 * vinikjkkj), which moves accounts between zapo, Baileys and whatsmeow.
 */

type GoBytes = string | null

type GoMessageKey = { CipherKey: GoBytes; MacKey: GoBytes; IV: GoBytes; Index: number }

type GoChain = {
	SenderRatchetKeyPublic: GoBytes
	SenderRatchetKeyPrivate: GoBytes
	ChainKey: { Key: GoBytes; Index: number }
	MessageKeys: GoMessageKey[] | null
}

export type GoState = {
	LocalIdentityPublic: GoBytes
	LocalRegistrationID: number
	NeedsRefresh: boolean
	PendingKeyExchange: unknown
	PendingPreKey: {
		PreKeyID: { Value: number; IsEmpty: boolean } | null
		SignedPreKeyID: number
		BaseKey: GoBytes
		KyberPreKeyID?: unknown
		KyberCiphertext?: unknown
	} | null
	PreviousCounter: number
	ReceiverChains: GoChain[] | null
	RemoteIdentityPublic: GoBytes
	RemoteRegistrationID: number
	RootKey: GoBytes
	SenderBaseKey: GoBytes
	SenderChain: GoChain
	SessionVersion: number
}

export type GoSession = { SessionState: GoState; PreviousStates: GoState[] | null }

type GoSenderKeyState = {
	Keys: { Iteration: number; IV: GoBytes; CipherKey: GoBytes; Seed: GoBytes }[] | null
	KeyID: number
	SenderChainKey: { Iteration: number; ChainKey: GoBytes }
	SigningKeyPrivate: GoBytes
	SigningKeyPublic: GoBytes
}

export type GoSenderKey = { SenderKeyStates: GoSenderKeyState[] | null }

/** The only session version classic (not post-quantum) Signal sessions have. */
const SESSION_VERSION = 3
/** The core refuses to skip further than this, and so do we. */
const MAX_RESERVED_STEPS = 2000
/** What Go computes for the last counter of a chain that never sent: 0 - 1 in 32 bits. */
const NOTHING_SENT = 0xffffffff
const NO_SALT = Buffer.alloc(32)
/** What Go writes in place of the private half of someone else's signing key. */
const NO_PRIVATE_KEY = Buffer.alloc(32).toString('base64')

const invalid = (what: string) => new Boom(`invalid Signal record: ${what}`, { statusCode: 500 })

const base64 = (bytes: Uint8Array) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')

const unbase64 = (value: GoBytes | undefined, length: number, what: string) => {
	const bytes = Buffer.from(value ?? '', 'base64')
	if (bytes.length !== length) throw invalid(what)
	return bytes
}

const publicKey = (value: GoBytes | undefined, what: string) => {
	const bytes = unbase64(value, 33, what)
	if (bytes[0] !== 5) throw invalid(what)
	return bytes
}

const count = (value: unknown, what: string) => {
	if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 0xffffffff) throw invalid(what)
	return value
}

const parse = <T>(row: Uint8Array): T => {
	try {
		return JSON.parse(Buffer.from(row.buffer, row.byteOffset, row.byteLength).toString('utf8'))
	} catch {
		// The parser's own message quotes the row, and the row is key material.
		throw invalid('not JSON')
	}
}

const chainFromGo = (chain: GoChain | null | undefined, isSender: boolean) => {
	if (!chain?.ChainKey) throw invalid('chain')
	return Buffer.concat([
		bytesField(1, publicKey(chain.SenderRatchetKeyPublic, 'ratchet key')),
		...(isSender ? [bytesField(2, unbase64(chain.SenderRatchetKeyPrivate, 32, 'private ratchet key'))] : []),
		bytesField(
			3,
			Buffer.concat([
				varintField(1, count(chain.ChainKey.Index, 'chain index')),
				bytesField(2, unbase64(chain.ChainKey.Key, 32, 'chain key'))
			])
		),
		...(chain.MessageKeys ?? []).map(key =>
			bytesField(
				4,
				Buffer.concat([
					varintField(1, count(key.Index, 'message key index')),
					bytesField(2, unbase64(key.CipherKey, 32, 'cipher key')),
					bytesField(3, unbase64(key.MacKey, 32, 'MAC key')),
					bytesField(4, unbase64(key.IV, 16, 'IV'))
				])
			)
		)
	])
}

const stateFromGo = (state: GoState) => {
	const pending = state.PendingPreKey
	if (state.SessionVersion !== SESSION_VERSION || pending?.KyberPreKeyID || pending?.KyberCiphertext) {
		throw invalid('post-quantum or unknown session version')
	}

	return Buffer.concat([
		varintField(1, state.SessionVersion),
		bytesField(2, publicKey(state.LocalIdentityPublic, 'local identity')),
		bytesField(3, publicKey(state.RemoteIdentityPublic, 'remote identity')),
		bytesField(4, unbase64(state.RootKey, 32, 'root key')),
		varintField(5, count(state.PreviousCounter, 'previous counter')),
		bytesField(6, chainFromGo(state.SenderChain, true)),
		...(state.ReceiverChains ?? []).map(chain => bytesField(7, chainFromGo(chain, false))),
		...(pending
			? [
					bytesField(
						9,
						Buffer.concat([
							...(pending.PreKeyID && !pending.PreKeyID.IsEmpty
								? [varintField(1, count(pending.PreKeyID.Value, 'pre-key id'))]
								: []),
							bytesField(2, publicKey(pending.BaseKey, 'pending base key')),
							varintField(3, count(pending.SignedPreKeyID, 'signed pre-key id'))
						])
					)
				]
			: []),
		varintField(10, count(state.RemoteRegistrationID, 'remote registration id')),
		varintField(11, count(state.LocalRegistrationID, 'local registration id')),
		varintField(12, state.NeedsRefresh ? 1 : 0),
		bytesField(13, publicKey(state.SenderBaseKey, 'base key'))
	])
}

/**
 * Whether `copy` shows that this session has already sent further than `current` says. Go can leave an older copy of a
 * session in its archive and later go on from that one. Sending from there would use counters a second time.
 */
const isRolledBack = (current: GoState, copy: GoState) => {
	const sender = current.SenderChain
	if (sender.SenderRatchetKeyPublic === copy.SenderChain?.SenderRatchetKeyPublic) {
		return copy.SenderChain.ChainKey.Index > sender.ChainKey.Index
	}

	const newest = current.ReceiverChains?.at(-1)?.SenderRatchetKeyPublic
	const chains = copy.ReceiverChains ?? []
	const position = chains.findIndex(chain => chain.SenderRatchetKeyPublic === newest)
	const stepsAhead = position < 0 ? 0 : chains.length - 1 - position
	// One step on, the copy still knows where the chain ended. After more steps nobody does.
	return (
		stepsAhead > 1 ||
		(stepsAhead === 1 && copy.PreviousCounter !== NOTHING_SENT && copy.PreviousCounter >= sender.ChainKey.Index)
	)
}

/** A whatsmeow session row as the core's native record. Throws on a row it can't use or read in full. */
export const sessionFromGo = (row: Uint8Array): Uint8Array => {
	const session = parse<GoSession | null>(row)
	if (!session?.SessionState) throw invalid('session state')

	// Go leaves copies behind when it goes back to an archived session. The core would decrypt a repeated message with
	// such a copy and continue from it, so only one state per session is kept: the current or most recently archived.
	const kept = new Map<GoBytes, { state: GoState; bytes: Buffer; isRolledBack: boolean }>()
	for (const state of [session.SessionState, ...(session.PreviousStates ?? [])]) {
		const bytes = stateFromGo(state)
		const known = kept.get(state.SenderBaseKey)
		if (!known) kept.set(state.SenderBaseKey, { state, bytes, isRolledBack: false })
		else known.isRolledBack ||= isRolledBack(known.state, state)
	}

	const [current, ...previous] = kept.values()
	if (current!.isRolledBack) throw invalid('an archived copy of the session is ahead of it')
	return Buffer.concat([
		bytesField(1, current!.bytes),
		...previous.flatMap(({ bytes, isRolledBack }) => (isRolledBack ? [] : [bytesField(2, bytes)]))
	])
}

/** The fields of one message; a repeated number keeps the last value, as protobuf readers do. */
class Fields {
	private readonly fields: WireField[]

	constructor(bytes: Uint8Array) {
		this.fields = [...readFields(bytes)]
	}

	all(field: number) {
		return this.fields.flatMap(({ field: id, value }) => (id === field && typeof value !== 'number' ? [value] : []))
	}

	bytes(field: number) {
		return this.all(field).pop()
	}

	number(field: number) {
		const found = this.fields.filter(({ field: id, value }) => id === field && typeof value === 'number').pop()
		return found?.value as number | undefined
	}

	key(field: number, length = 32) {
		const value = this.bytes(field)
		if (value?.length !== length) throw invalid(`field ${field}`)
		return base64(value)
	}

	/** Go reads only keys with their type byte. The core also keeps bare ones. */
	publicKey(field: number) {
		const value = this.bytes(field)
		if (value?.length === 32) return base64(Buffer.concat([Buffer.from([5]), value]))
		if (value?.length !== 33 || value[0] !== 5) throw invalid(`field ${field}`)
		return base64(value)
	}
}

const messageKeyToGo = (bytes: Uint8Array): GoMessageKey => {
	const key = new Fields(bytes)
	const Index = key.number(1) ?? 0
	if (key.bytes(2)?.length === 32 && key.bytes(3)?.length === 32 && key.bytes(4)?.length === 16) {
		return { CipherKey: key.key(2), MacKey: key.key(3), IV: key.key(4, 16), Index }
	}

	// The core stores the seed of a skipped key, Go what is derived from it.
	const seed = key.bytes(100)
	if (seed?.length !== 32) throw invalid('message key')
	const derived = Buffer.from(hkdfSync('sha256', seed, NO_SALT, 'WhisperMessageKeys', 80))
	return {
		CipherKey: base64(derived.subarray(0, 32)),
		MacKey: base64(derived.subarray(32, 64)),
		IV: base64(derived.subarray(64)),
		Index
	}
}

const chainToGo = (chain: Fields, rootKey: Uint8Array, privateKey: GoBytes, reservedUntil = 0): GoChain => {
	const position = new Fields(chain.bytes(3) ?? new Uint8Array())
	let Index = position.number(1) ?? 0
	// Rows moved from 6.x have receiving chains that were closed and have no
	// key left. Go needs one. It must stay secret, or anyone could write
	// messages for that chain, and it must not be the real one, which is gone.
	let key: Uint8Array =
		position.bytes(2) ??
		createHmac('sha256', rootKey)
			.update('closed receiving chain')
			.update(chain.bytes(1) ?? '')
			.digest()
	if (key.length !== 32) throw invalid('chain key')
	if (reservedUntil - Index > MAX_RESERVED_STEPS) throw invalid('reserved counters')
	// Counters below a reservation may already be on the wire, and Go knows no
	// reservations, so the row it reads has to start after them.
	for (; Index < reservedUntil; Index++)
		key = createHmac('sha256', key)
			.update(Buffer.from([2]))
			.digest()

	return {
		SenderRatchetKeyPublic: chain.publicKey(1),
		SenderRatchetKeyPrivate: privateKey,
		ChainKey: { Key: base64(key), Index },
		MessageKeys: chain.all(4).map(messageKeyToGo)
	}
}

const stateToGo = (bytes: Uint8Array, reservedUntil?: number): GoState => {
	const state = new Fields(bytes)
	const rootKey = state.bytes(4)
	const senderBytes = state.bytes(6)
	if (!rootKey || !senderBytes) throw invalid('session without a sending chain')

	const sender = new Fields(senderBytes)
	if (!new Fields(sender.bytes(3) ?? new Uint8Array()).bytes(2)) throw invalid('closed sending chain')
	const pendingBytes = state.bytes(9)
	const pending = pendingBytes && new Fields(pendingBytes)
	if (state.number(1) !== SESSION_VERSION || pending?.number(4) !== undefined || pending?.bytes(5)) {
		throw invalid('post-quantum or unknown session version')
	}

	const preKeyId = pending?.number(1)
	// Go writes the fields in this order. Keeping it makes an unchanged session the same bytes.
	return {
		LocalIdentityPublic: state.publicKey(2),
		LocalRegistrationID: state.number(11) ?? 0,
		NeedsRefresh: !!state.number(12),
		PendingKeyExchange: null,
		PendingPreKey: pending
			? {
					PreKeyID: preKeyId === undefined ? null : { Value: preKeyId, IsEmpty: false },
					SignedPreKeyID: pending.number(3) ?? 0,
					BaseKey: pending.publicKey(2)
				}
			: null,
		PreviousCounter: state.number(5) ?? 0,
		ReceiverChains: state.all(7).map(chain => chainToGo(new Fields(chain), rootKey, null)),
		RemoteIdentityPublic: state.publicKey(3),
		RemoteRegistrationID: state.number(10) ?? 0,
		RootKey: state.key(4),
		SenderBaseKey: state.publicKey(13),
		SenderChain: chainToGo(sender, rootKey, sender.key(2), reservedUntil),
		SessionVersion: SESSION_VERSION
	}
}

export type GoSessionRow = {
	/** The row, or undefined when the record has no session that can send. */
	row?: Buffer
	/** Archived states Go could not have loaded. One of them makes Go refuse the whole row. */
	dropped: number
}

/** A native session record as a whatsmeow row. */
export const sessionToGo = (record: Uint8Array): GoSessionRow => {
	const session = new Fields(record)
	const current = session.bytes(1)
	const previous = session.all(2)
	if (!current) return { dropped: previous.length }

	const PreviousStates = previous.flatMap(state => {
		try {
			return [stateToGo(state)]
		} catch {
			return []
		}
	})
	const row: GoSession = { SessionState: stateToGo(current, session.number(100)), PreviousStates }
	return { row: Buffer.from(JSON.stringify(row)), dropped: previous.length - PreviousStates.length }
}

/** A whatsmeow sender key row as the core's native record. */
export const senderKeyFromGo = (row: Uint8Array): Uint8Array =>
	Buffer.concat(
		(parse<GoSenderKey | null>(row)?.SenderKeyStates ?? []).map(state => {
			const privateKey = Buffer.from(state.SigningKeyPrivate ?? '', 'base64')
			return bytesField(
				1,
				Buffer.concat([
					varintField(1, count(state.KeyID, 'sender key id')),
					bytesField(
						2,
						Buffer.concat([
							varintField(1, count(state.SenderChainKey?.Iteration, 'sender key iteration')),
							bytesField(2, unbase64(state.SenderChainKey?.ChainKey, 32, 'sender chain key'))
						])
					),
					bytesField(
						3,
						Buffer.concat([
							bytesField(1, publicKey(state.SigningKeyPublic, 'signing key')),
							...(privateKey.length === 32 && privateKey.some(byte => byte !== 0) ? [bytesField(2, privateKey)] : [])
						])
					),
					...(state.Keys ?? []).map(key =>
						bytesField(
							4,
							Buffer.concat([
								varintField(1, count(key.Iteration, 'sender message key iteration')),
								bytesField(2, unbase64(key.Seed, 32, 'sender message key seed'))
							])
						)
					)
				])
			)
		})
	)

/** A native sender key record as a whatsmeow row. */
export const senderKeyToGo = (record: Uint8Array): Buffer => {
	const fields = new Fields(record)
	const reservedUntil = fields.number(100) ?? 0
	const SenderKeyStates = fields.all(1).map((bytes, position): GoSenderKeyState => {
		const state = new Fields(bytes)
		const chain = new Fields(state.bytes(2) ?? new Uint8Array())
		const signing = new Fields(state.bytes(3) ?? new Uint8Array())
		let Iteration = chain.number(1) ?? 0
		let ChainKey = chain.key(2)
		if (position === 0) {
			if (reservedUntil - Iteration > MAX_RESERVED_STEPS) throw invalid('reserved counters')
			for (; Iteration < reservedUntil; Iteration++) {
				ChainKey = createHmac('sha256', Buffer.from(ChainKey, 'base64'))
					.update(Buffer.from([2]))
					.digest('base64')
			}
		}

		return {
			Keys: state.all(4).map(keyBytes => {
				const key = new Fields(keyBytes)
				const seed = key.bytes(2)
				if (seed?.length !== 32) throw invalid('sender message key')
				const derived = Buffer.from(hkdfSync('sha256', seed, NO_SALT, 'WhisperGroup', 48))
				return {
					Iteration: key.number(1) ?? 0,
					IV: base64(derived.subarray(0, 16)),
					CipherKey: base64(derived.subarray(16)),
					Seed: base64(seed)
				}
			}),
			KeyID: state.number(1) ?? 0,
			SenderChainKey: { Iteration, ChainKey },
			SigningKeyPrivate: signing.bytes(2)?.length === 32 ? signing.key(2) : NO_PRIVATE_KEY,
			SigningKeyPublic: signing.publicKey(1)
		}
	})
	return Buffer.from(JSON.stringify({ SenderKeyStates } satisfies GoSenderKey))
}

/** How many keys of one sender both libraries keep. */
const MAX_SENDER_KEY_STATES = 5

/** Two whatsmeow rows of the same sender as one, with the keys only `other` has in front, as they arrived later. */
export const mergeSenderKeys = (row: Uint8Array, other: Uint8Array): Buffer => {
	const states = parse<GoSenderKey>(row).SenderKeyStates ?? []
	const known = new Set(states.map(state => state.KeyID))
	const added = (parse<GoSenderKey>(other).SenderKeyStates ?? []).filter(state => !known.has(state.KeyID))
	return Buffer.from(JSON.stringify({ SenderKeyStates: [...added, ...states].slice(0, MAX_SENDER_KEY_STATES) }))
}
