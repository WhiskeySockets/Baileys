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

const uint8ToBase64 = (Uint8Array.prototype as { toBase64?: (this: Uint8Array) => string }).toBase64
const base64 = uint8ToBase64
	? (bytes: Uint8Array) => uint8ToBase64.call(bytes)
	: (bytes: Uint8Array) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')

const taggedKeyScratch = new Uint8Array(33)
taggedKeyScratch[0] = 5

const encodeKey = (value: Uint8Array | undefined, field: number, length = 32): string => {
	if (value?.length !== length) throw invalid(`field ${field}`)
	return base64(value)
}

const encodePublicKey = (value: Uint8Array | undefined, field: number): string => {
	if (value?.length === 32) {
		taggedKeyScratch.set(value, 1)
		return base64(taggedKeyScratch)
	}

	if (value?.length !== 33 || value[0] !== 5) throw invalid(`field ${field}`)
	return base64(value)
}

/** Single-pass protobuf wire walker without generator or wrapper-object allocations. */
const walkFields = (
	buf: Uint8Array,
	onVarint: (field: number, value: number) => void,
	onBytes: (field: number, value: Uint8Array) => void
) => {
	const len = buf.length
	let pos = 0

	const readVarint = () => {
		let result = 0
		let shift = 0
		for (;;) {
			if (pos >= len) {
				throw new Boom('truncated varint in protobuf data', { statusCode: 400 })
			}

			const byte = buf[pos++]!
			if (shift === 63 && byte > 1) {
				throw new Boom('invalid varint in protobuf data', { statusCode: 400 })
			}

			result += (byte & 0x7f) * 2 ** shift
			if (!(byte & 0x80)) {
				return result
			}

			shift += 7
		}
	}

	while (pos < len) {
		const key = readVarint()
		const field = Math.floor(key / 8)
		if (field === 0 || key > 0xffffffff) {
			throw new Boom('invalid field tag in protobuf data', { statusCode: 400 })
		}

		const wireType = key % 8
		if (wireType === 0) {
			onVarint(field, readVarint())
		} else if (wireType === 2) {
			const size = readVarint()
			if (pos + size > len) {
				throw new Boom('truncated field in protobuf data', { statusCode: 400 })
			}

			onBytes(field, buf.subarray(pos, pos + size))
			pos += size
		} else if (wireType === 1) {
			if (pos + 8 > len) throw new Boom('truncated field in protobuf data', { statusCode: 400 })
			pos += 8
		} else if (wireType === 5) {
			if (pos + 4 > len) throw new Boom('truncated field in protobuf data', { statusCode: 400 })
			pos += 4
		} else {
			throw new Boom(`unsupported wire type ${wireType} in protobuf data`, { statusCode: 400 })
		}
	}
}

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
		const values: Uint8Array[] = []
		for (const { field: id, value } of this.fields) {
			if (id === field && typeof value !== 'number') values.push(value)
		}

		return values
	}

	bytes(field: number) {
		for (let i = this.fields.length - 1; i >= 0; i--) {
			const { field: id, value } = this.fields[i]!
			if (id === field && typeof value !== 'number') return value
		}
	}

	number(field: number) {
		for (let i = this.fields.length - 1; i >= 0; i--) {
			const { field: id, value } = this.fields[i]!
			if (id === field && typeof value === 'number') return value
		}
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

const messageKeyToGoJson = (bytes: Uint8Array): string => {
	let index = 0
	let cipherKey: Uint8Array | undefined
	let macKey: Uint8Array | undefined
	let iv: Uint8Array | undefined
	let seed: Uint8Array | undefined
	walkFields(
		bytes,
		(field, value) => {
			if (field === 1) index = value
		},
		(field, value) => {
			if (field === 2) cipherKey = value
			else if (field === 3) macKey = value
			else if (field === 4) iv = value
			else if (field === 100) seed = value
		}
	)
	if (cipherKey?.length === 32 && macKey?.length === 32 && iv?.length === 16) {
		return `{"CipherKey":"${base64(cipherKey)}","MacKey":"${base64(macKey)}","IV":"${base64(iv)}","Index":${index}}`
	}

	// The core stores the seed of a skipped key, Go what is derived from it.
	if (seed?.length !== 32) throw invalid('message key')
	const derived = Buffer.from(hkdfSync('sha256', seed, NO_SALT, 'WhisperMessageKeys', 80))
	return `{"CipherKey":"${base64(derived.subarray(0, 32))}","MacKey":"${base64(derived.subarray(32, 64))}","IV":"${base64(derived.subarray(64))}","Index":${index}}`
}

const chainToGoJson = (bytes: Uint8Array, rootKey: Uint8Array, isSender: boolean, reservedUntil = 0): string => {
	let ratchetPub: Uint8Array | undefined
	let ratchetPriv: Uint8Array | undefined
	let chainKeyBytes: Uint8Array | undefined
	let messageKeys: Uint8Array[] | undefined
	walkFields(
		bytes,
		() => {},
		(field, value) => {
			if (field === 1) ratchetPub = value
			else if (field === 2) ratchetPriv = value
			else if (field === 3) chainKeyBytes = value
			else if (field === 4) (messageKeys ??= []).push(value)
		}
	)

	let index = 0
	let keyBytes: Uint8Array | undefined
	if (chainKeyBytes) {
		walkFields(
			chainKeyBytes,
			(field, value) => {
				if (field === 1) index = value
			},
			(field, value) => {
				if (field === 2) keyBytes = value
			}
		)
	}

	if (isSender && !keyBytes) throw invalid('closed sending chain')
	// Rows moved from 6.x have receiving chains that were closed and have no
	// key left. Go needs one. It must stay secret, or anyone could write
	// messages for that chain, and it must not be the real one, which is gone.
	let key: Uint8Array =
		keyBytes ??
		createHmac('sha256', rootKey)
			.update('closed receiving chain')
			.update(ratchetPub ?? '')
			.digest()
	if (key.length !== 32) throw invalid('chain key')
	if (reservedUntil - index > MAX_RESERVED_STEPS) throw invalid('reserved counters')
	// Counters below a reservation may already be on the wire, and Go knows no
	// reservations, so the row it reads has to start after them.
	for (; index < reservedUntil; index++)
		key = createHmac('sha256', key)
			.update(Buffer.from([2]))
			.digest()

	const pubStr = encodePublicKey(ratchetPub, 1)
	const privJson = isSender ? `"${encodeKey(ratchetPriv, 2)}"` : 'null'
	let mkJson = ''
	if (messageKeys) {
		for (let i = 0; i < messageKeys.length; i++) {
			if (i > 0) mkJson += ','
			mkJson += messageKeyToGoJson(messageKeys[i]!)
		}
	}

	return `{"SenderRatchetKeyPublic":"${pubStr}","SenderRatchetKeyPrivate":${privJson},"ChainKey":{"Key":"${base64(key)}","Index":${index}},"MessageKeys":[${mkJson}]}`
}

const stateToGoJson = (bytes: Uint8Array, reservedUntil?: number): string => {
	let version: number | undefined
	let localIdentity: Uint8Array | undefined
	let remoteIdentity: Uint8Array | undefined
	let rootKey: Uint8Array | undefined
	let previousCounter = 0
	let senderBytes: Uint8Array | undefined
	let receiverChains: Uint8Array[] | undefined
	let pendingBytes: Uint8Array | undefined
	let remoteReg = 0
	let localReg = 0
	let needsRefresh = 0
	let baseKey: Uint8Array | undefined

	walkFields(
		bytes,
		(field, value) => {
			if (field === 1) version = value
			else if (field === 5) previousCounter = value
			else if (field === 10) remoteReg = value
			else if (field === 11) localReg = value
			else if (field === 12) needsRefresh = value
		},
		(field, value) => {
			if (field === 2) localIdentity = value
			else if (field === 3) remoteIdentity = value
			else if (field === 4) rootKey = value
			else if (field === 6) senderBytes = value
			else if (field === 7) (receiverChains ??= []).push(value)
			else if (field === 9) pendingBytes = value
			else if (field === 13) baseKey = value
		}
	)

	if (!rootKey || !senderBytes) throw invalid('session without a sending chain')

	let pendingJson = 'null'
	if (pendingBytes) {
		let preKeyId: number | undefined
		let pendingBaseKey: Uint8Array | undefined
		let signedPreKeyId = 0
		let kyberId: number | undefined
		let kyberCiphertext: Uint8Array | undefined
		walkFields(
			pendingBytes,
			(field, value) => {
				if (field === 1) preKeyId = value
				else if (field === 3) signedPreKeyId = value
				else if (field === 4) kyberId = value
			},
			(field, value) => {
				if (field === 2) pendingBaseKey = value
				else if (field === 5) kyberCiphertext = value
			}
		)
		if (version !== SESSION_VERSION || kyberId !== undefined || kyberCiphertext) {
			throw invalid('post-quantum or unknown session version')
		}

		const preKeyJson = preKeyId === undefined ? 'null' : `{"Value":${preKeyId},"IsEmpty":false}`
		pendingJson = `{"PreKeyID":${preKeyJson},"SignedPreKeyID":${signedPreKeyId},"BaseKey":"${encodePublicKey(pendingBaseKey, 2)}"}`
	} else if (version !== SESSION_VERSION) {
		throw invalid('post-quantum or unknown session version')
	}

	// Validate sender chain before encoding receivers, matching the original order.
	const senderJson = chainToGoJson(senderBytes, rootKey, true, reservedUntil)
	let receiversJson = ''
	if (receiverChains) {
		for (let i = 0; i < receiverChains.length; i++) {
			if (i > 0) receiversJson += ','
			receiversJson += chainToGoJson(receiverChains[i]!, rootKey, false)
		}
	}

	// Go writes the fields in this order. Keeping it makes an unchanged session the same bytes.
	return (
		`{"LocalIdentityPublic":"${encodePublicKey(localIdentity, 2)}",` +
		`"LocalRegistrationID":${localReg},` +
		`"NeedsRefresh":${needsRefresh ? 'true' : 'false'},` +
		`"PendingKeyExchange":null,` +
		`"PendingPreKey":${pendingJson},` +
		`"PreviousCounter":${previousCounter},` +
		`"ReceiverChains":[${receiversJson}],` +
		`"RemoteIdentityPublic":"${encodePublicKey(remoteIdentity, 3)}",` +
		`"RemoteRegistrationID":${remoteReg},` +
		`"RootKey":"${encodeKey(rootKey, 4)}",` +
		`"SenderBaseKey":"${encodePublicKey(baseKey, 13)}",` +
		`"SenderChain":${senderJson},` +
		`"SessionVersion":${SESSION_VERSION}}`
	)
}

export type GoSessionRow = {
	/** The row, or undefined when the record has no session that can send. */
	row?: Buffer
	/** Archived states Go could not have loaded. One of them makes Go refuse the whole row. */
	dropped: number
}

/** A native session record as a whatsmeow row. */
export const sessionToGo = (record: Uint8Array): GoSessionRow => {
	let current: Uint8Array | undefined
	let previous: Uint8Array[] | undefined
	let reservedUntil: number | undefined
	walkFields(
		record,
		(field, value) => {
			if (field === 100) reservedUntil = value
		},
		(field, value) => {
			if (field === 1) current = value
			else if (field === 2) (previous ??= []).push(value)
		}
	)
	if (!current) return { dropped: previous?.length ?? 0 }

	let prevJson = ''
	let keptPrevious = 0
	if (previous) {
		for (let i = 0; i < previous.length; i++) {
			try {
				const encoded = stateToGoJson(previous[i]!)
				if (keptPrevious > 0) prevJson += ','
				prevJson += encoded
				keptPrevious++
			} catch {
				// Archived states Go cannot read are omitted.
			}
		}
	}

	const currentJson = stateToGoJson(current, reservedUntil)
	return {
		row: Buffer.from(`{"SessionState":${currentJson},"PreviousStates":[${prevJson}]}`),
		dropped: (previous?.length ?? 0) - keptPrevious
	}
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
