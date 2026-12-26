/**
 * The bytes that `openSqliteAuthStore()` saves for sessions, message secrets and values that are bytes anyway. They are
 * most of what a message changes, and less than half as long as their JSON. All other values are saved as JSON text.
 *
 * A value only becomes bytes if they give back exactly what its JSON would. Anything unexpected stays JSON.
 */
import type { LegacySessionRecord } from 'libsignal/session-format'
import type { MessageSecretRecord } from '../Types'

/** The first byte of a value. Files of users have them, so a number never gets another meaning. */
const BYTES = 1
const SECRET = 2
const SESSION = 3

const SECRET_LENGTH = 32
const PRIVATE_KEY_LENGTH = 32
const PUBLIC_KEY_LENGTH = 33
const SECRET_ROW_LENGTH = 1 + 4 + 4 + SECRET_LENGTH
/** The first byte and the length, without which a row that was cut off would give a shorter key. */
const BYTES_HEAD_LENGTH = 1 + 4
const MAX_INT = 0xffff_ffff_ffff
/** Of both kinds of keys, as private ones are padded. */
const BASE64_LENGTH = 44
/** The character before the padding has two bits that belong to no byte, and only comes back the same if they are 0. */
const PRIVATE_KEY_END = /[AEIMQUYcgkosw048]=$/

type Chain = {
	chainKey: { counter: number; key?: string }
	chainType: number
	messageKeys: { [index: string]: string }
}

type SessionEntry = {
	registrationId: number
	currentRatchet: {
		ephemeralKeyPair: { pubKey: string; privKey: string }
		lastRemoteEphemeralKey: string
		previousCounter: number
		rootKey: string
	}
	indexInfo: {
		baseKey: string
		baseKeyType: number
		closed: number
		used: number
		created: number
		remoteIdentityKey: string
	}
	_chains: { [ratchetKey: string]: Chain }
	pendingPreKey?: { preKeyId?: number; signedKeyId: number; baseKey: string }
}

/** Thrown for a value that has to stay JSON. Not an `Error`, as it never leaves this file and a stack costs a lot. */
const STAYS_JSON = Symbol('stays JSON')

const bufferToJSON = Buffer.prototype.toJSON

/** Whether this is a byte array whose JSON has nothing but its bytes. A property of its own could change that. */
const isOnlyBytes = (value: unknown): value is Uint8Array => {
	if (!(value instanceof Uint8Array)) return false
	const { data, toJSON } = value as { data?: unknown; toJSON?: unknown }
	return data === undefined && (toJSON === undefined || toJSON === bufferToJSON)
}

const RECORD = ['_sessions', 'version']
const RECORD_WITH_LIMIT = [...RECORD, 'skippedMessageKeyLimit']
const ENTRY = ['registrationId', 'currentRatchet', 'indexInfo', '_chains']
const ENTRY_WITH_PENDING = [...ENTRY, 'pendingPreKey']
const RATCHET = ['ephemeralKeyPair', 'lastRemoteEphemeralKey', 'previousCounter', 'rootKey']
const KEY_PAIR = ['pubKey', 'privKey']
const INDEX_INFO = ['baseKey', 'baseKeyType', 'closed', 'used', 'created', 'remoteIdentityKey']
const PENDING = ['signedKeyId', 'baseKey']
const PENDING_WITH_ID = ['preKeyId', ...PENDING]
const CHAIN = ['chainKey', 'chainType', 'messageKeys']
const CHAIN_KEY = ['counter']
const CHAIN_KEY_WITH_KEY = [...CHAIN_KEY, 'key']

/** Arrays, byte arrays and instances of classes have a JSON of their own. */
const assertPlainObject = (value: object): void => {
	// `in` throws an error itself for what isn't an object
	if ('toJSON' in value) throw STAYS_JSON
	const prototype: unknown = Object.getPrototypeOf(value)
	if (prototype !== Object.prototype && prototype !== null) throw STAYS_JSON
}

/** Checks that an object has just these properties, in this order, as reading will give it the same ones. */
const assertKeys = (value: object, keys: readonly string[]): void => {
	assertPlainObject(value)
	let count = 0
	for (const key in value) {
		if (key !== keys[count++]) throw STAYS_JSON
	}

	if (count !== keys.length) throw STAYS_JSON
}

/**
 * The properties of an object whose names are data, so that hardly two of these objects have the same ones. `for in` and
 * `Object.keys()` would leave a list of the names in memory for as long as each object lives.
 */
const entriesOf = <T>(value: { [name: string]: T }): [name: string, value: T][] => {
	assertPlainObject(value)
	return Object.entries(value)
}

/** Collects numbers and keys apart, so that one call can turn all the keys into bytes. */
class SessionWriter {
	private readonly numbers: number[] = []
	private readonly publicKeys = new Map<string, number>()
	private keys = ''

	/** Seven bits per byte, the lowest first. The sign is the lowest bit of all. */
	int(value: number) {
		if (!Number.isInteger(value) || value > MAX_INT || value < -MAX_INT) throw STAYS_JSON
		let rest = value < 0 ? value * -2 - 1 : value * 2
		while (rest > 127) {
			this.numbers.push((rest % 128) + 128)
			rest = Math.floor(rest / 128)
		}

		this.numbers.push(rest)
	}

	/** Many are in a record more than once, such as names of chains. The first one is written, the others are its number. */
	publicKey(text: string | undefined) {
		if (typeof text !== 'string' || text.length !== BASE64_LENGTH) throw STAYS_JSON
		const number = this.publicKeys.get(text)
		this.int(number ?? 0)
		if (number) return
		this.publicKeys.set(text, this.publicKeys.size + 1)
		this.keys += text
	}

	/** Its padding would end the base64 of all keys, so it gets a 33rd byte, which is 0. */
	privateKey(text: string | undefined) {
		if (typeof text !== 'string' || !PRIVATE_KEY_END.test(text) || text.length !== BASE64_LENGTH) throw STAYS_JSON
		this.keys += text.slice(0, -1) + 'A'
	}

	done(): Buffer {
		const { numbers, keys } = this
		const start = 3 + numbers.length
		const bytes = Buffer.allocUnsafeSlow(start + (keys.length / 4) * 3)
		bytes[0] = SESSION
		// throws an error for more than fit
		bytes.writeUInt16BE(numbers.length, 1)
		bytes.set(numbers, 3)
		// Node also reads other spellings of base64, which would come back as the usual one
		if (bytes.write(keys, start, 'base64') !== bytes.length - start || bytes.toString('base64', start) !== keys) {
			throw STAYS_JSON
		}

		return bytes
	}
}

class SessionReader {
	private readonly publicKeys: string[] = []
	private numberAt = 3
	private readonly numbersEnd: number
	private keyAt: number

	constructor(private readonly bytes: Buffer) {
		this.numbersEnd = this.keyAt = bytes.length < 3 ? 3 : 3 + bytes.readUInt16BE(1)
	}

	int(): number {
		let value = 0
		let unit = 1
		let byte: number
		do {
			// after the last one this reads anything or 0, and `end()` notices
			byte = this.bytes[this.numberAt++]!
			value += (byte & 127) * unit
			unit *= 128
		} while (byte > 127)

		return value % 2 ? (value + 1) / -2 : value / 2
	}

	publicKey(): string {
		const number = this.int()
		const key = number ? this.publicKeys[number - 1] : this.key(PUBLIC_KEY_LENGTH)
		if (!key) throw damaged()
		if (!number) this.publicKeys.push(key)
		return key
	}

	privateKey(): string {
		return this.key(PRIVATE_KEY_LENGTH)
	}

	end() {
		if (this.numberAt !== this.numbersEnd || this.keyAt !== this.bytes.length) throw damaged()
	}

	private key(length: number): string {
		const start = this.keyAt
		this.keyAt += PUBLIC_KEY_LENGTH
		if (this.keyAt > this.bytes.length) throw damaged()
		return this.bytes.toString('base64', start, start + length)
	}
}

const damaged = () => new Error('A record in the SQLite auth store is damaged')

const HAS_PENDING_PRE_KEY = 1
const HAS_PRE_KEY_ID = 2

const writeChain = (to: SessionWriter, ratchetKey: string, chain: Chain) => {
	assertKeys(chain, CHAIN)
	const { chainKey, chainType, messageKeys } = chain
	const hasKey = 'key' in chainKey
	assertKeys(chainKey, hasKey ? CHAIN_KEY_WITH_KEY : CHAIN_KEY)
	to.publicKey(ratchetKey)
	to.int(chainType)
	to.int(chainKey.counter)
	to.int(hasKey ? 1 : 0)
	if (hasKey) to.privateKey(chainKey.key)
	const seeds = entriesOf(messageKeys)
	to.int(seeds.length)
	for (const [index, seed] of seeds) {
		if (String(Number(index)) !== index) throw STAYS_JSON
		to.int(Number(index))
		to.privateKey(seed)
	}
}

const writeEntry = (to: SessionWriter, id: string, entry: SessionEntry) => {
	const hasPending = 'pendingPreKey' in entry
	assertKeys(entry, hasPending ? ENTRY_WITH_PENDING : ENTRY)
	const { currentRatchet: ratchet, indexInfo: info, _chains: chains, pendingPreKey } = entry
	assertKeys(ratchet, RATCHET)
	assertKeys(ratchet.ephemeralKeyPair, KEY_PAIR)
	assertKeys(info, INDEX_INFO)
	to.publicKey(id)
	to.int(entry.registrationId)
	to.publicKey(ratchet.ephemeralKeyPair.pubKey)
	to.privateKey(ratchet.ephemeralKeyPair.privKey)
	to.publicKey(ratchet.lastRemoteEphemeralKey)
	to.int(ratchet.previousCounter)
	to.privateKey(ratchet.rootKey)
	to.publicKey(info.baseKey)
	to.int(info.baseKeyType)
	to.int(info.closed)
	to.int(info.used)
	to.int(info.created)
	to.publicKey(info.remoteIdentityKey)
	const allChains = entriesOf(chains)
	to.int(allChains.length)
	for (const [ratchetKey, chain] of allChains) writeChain(to, ratchetKey, chain)
	if (!hasPending) {
		to.int(0)
		return
	}

	// JSON leaves out an ID that is `undefined`
	assertKeys(pendingPreKey!, 'preKeyId' in pendingPreKey! ? PENDING_WITH_ID : PENDING)
	const { preKeyId, signedKeyId, baseKey } = pendingPreKey!
	to.int(preKeyId === undefined ? HAS_PENDING_PRE_KEY : HAS_PENDING_PRE_KEY | HAS_PRE_KEY_ID)
	if (preKeyId !== undefined) to.int(preKeyId)
	to.int(signedKeyId)
	to.publicKey(baseKey)
}

const encodeSession = (record: LegacySessionRecord): Buffer => {
	const hasLimit = 'skippedMessageKeyLimit' in record
	assertKeys(record, hasLimit ? RECORD_WITH_LIMIT : RECORD)
	if (record.version !== 'v1') throw STAYS_JSON
	const sessions = entriesOf(record._sessions as { [id: string]: SessionEntry })
	const to = new SessionWriter()
	to.int(sessions.length)
	for (const [id, entry] of sessions) writeEntry(to, id, entry)
	to.int(hasLimit ? 1 : 0)
	if (hasLimit) to.int(record.skippedMessageKeyLimit!)
	return to.done()
}

/** A time to write, or 0 for none. */
const secondsOf = (value: number | undefined): number => {
	if (value === undefined) return 0
	if (!Number.isInteger(value) || value < 1 || value > 0xffff_ffff) throw STAYS_JSON
	return value
}

const SECRET_KEYS = ['secret', 'timestampS', 'expiresAtS']

const encodeSecret = (record: MessageSecretRecord): Buffer => {
	const { secret, timestampS, expiresAtS } = record
	if (!isOnlyBytes(secret) || secret.length !== SECRET_LENGTH) throw STAYS_JSON
	assertPlainObject(record)
	let last = -1
	let listed = 0
	for (const key in record) {
		const position = SECRET_KEYS.indexOf(key)
		if (position <= last) throw STAYS_JSON
		last = position
		if (record[key as keyof MessageSecretRecord] !== undefined) listed++
	}

	// JSON leaves out a property that is not listed
	if (listed !== 1 + Number(timestampS !== undefined) + Number(expiresAtS !== undefined)) throw STAYS_JSON

	const bytes = Buffer.allocUnsafeSlow(SECRET_ROW_LENGTH)
	bytes[0] = SECRET
	bytes.writeUInt32BE(secondsOf(timestampS), 1)
	bytes.writeUInt32BE(secondsOf(expiresAtS), 5)
	bytes.set(secret, 9)
	return bytes
}

const readChain = (from: SessionReader): [string, Chain] => {
	const ratchetKey = from.publicKey()
	const chainType = from.int()
	const counter = from.int()
	const chainKey = from.int() ? { counter, key: from.privateKey() } : { counter }
	const messageKeys: Chain['messageKeys'] = {}
	for (let left = from.int(); left > 0; left--) messageKeys[from.int()] = from.privateKey()
	return [ratchetKey, { chainKey, chainType, messageKeys }]
}

const readEntry = (from: SessionReader): [string, SessionEntry] => {
	// the order of the properties is that of the JSON
	const id = from.publicKey()
	const registrationId = from.int()
	const ephemeralKeyPair = { pubKey: from.publicKey(), privKey: from.privateKey() }
	const currentRatchet = {
		ephemeralKeyPair,
		lastRemoteEphemeralKey: from.publicKey(),
		previousCounter: from.int(),
		rootKey: from.privateKey()
	}
	const indexInfo = {
		baseKey: from.publicKey(),
		baseKeyType: from.int(),
		closed: from.int(),
		used: from.int(),
		created: from.int(),
		remoteIdentityKey: from.publicKey()
	}
	const _chains: SessionEntry['_chains'] = {}
	for (let left = from.int(); left > 0; left--) {
		const [ratchetKey, chain] = readChain(from)
		_chains[ratchetKey] = chain
	}

	const pending = from.int()
	if (!pending) return [id, { registrationId, currentRatchet, indexInfo, _chains }]
	const pendingPreKey =
		pending & HAS_PRE_KEY_ID
			? { preKeyId: from.int(), signedKeyId: from.int(), baseKey: from.publicKey() }
			: { signedKeyId: from.int(), baseKey: from.publicKey() }
	return [id, { registrationId, currentRatchet, indexInfo, _chains, pendingPreKey }]
}

const decodeSession = (from: SessionReader): LegacySessionRecord => {
	const _sessions: { [id: string]: SessionEntry } = {}
	for (let left = from.int(); left > 0; left--) {
		const [id, entry] = readEntry(from)
		_sessions[id] = entry
	}

	return from.int() ? { _sessions, version: 'v1', skippedMessageKeyLimit: from.int() } : { _sessions, version: 'v1' }
}

const decodeSecret = (bytes: Buffer): MessageSecretRecord => {
	if (bytes.length !== SECRET_ROW_LENGTH) throw damaged()
	const timestampS = bytes.readUInt32BE(1)
	const expiresAtS = bytes.readUInt32BE(5)
	const secret = Buffer.from(bytes.subarray(9))
	// properties that are added later take more memory in V8
	if (timestampS && expiresAtS) return { secret, timestampS, expiresAtS }
	if (timestampS) return { secret, timestampS }
	return expiresAtS ? { secret, expiresAtS } : { secret }
}

/**
 * Turns a value of the key store into bytes, if it is one of those that have a form for it.
 *
 * @param type - the type of the record
 * @param value - the value
 * @returns the bytes for {@link fromStoredBytes}, or `undefined` if the value has to be saved as JSON
 */
export const toStoredBytes = (type: string, value: unknown): Buffer | undefined => {
	// The store makes a message of the JSON of this type, whatever is in it.
	if (type === 'app-state-sync-key') return undefined
	if (isOnlyBytes(value)) {
		const bytes = Buffer.allocUnsafeSlow(BYTES_HEAD_LENGTH + value.length)
		bytes[0] = BYTES
		bytes.writeUInt32BE(value.length, 1)
		bytes.set(value, BYTES_HEAD_LENGTH)
		return bytes
	}

	if (typeof value !== 'object' || value === null) return undefined
	try {
		if (type === 'session' && '_sessions' in value) return encodeSession(value as LegacySessionRecord)
		if (type === 'message-secret' && 'secret' in value) return encodeSecret(value as MessageSecretRecord)
	} catch {
		// whatever is wrong with it, the JSON shows it as before
	}

	return undefined
}

/**
 * Reads what {@link toStoredBytes} gave.
 *
 * @param stored - the bytes
 * @returns the same value that its JSON would give with `BufferJSON.reviver`
 * @throws `Error` if they are damaged
 */
export const fromStoredBytes = (stored: Uint8Array): unknown => {
	const bytes = Buffer.from(stored.buffer, stored.byteOffset, stored.byteLength)
	switch (bytes[0]) {
		case BYTES: {
			const length = bytes.length - BYTES_HEAD_LENGTH
			if (length < 0 || bytes.readUInt32BE(1) !== length) throw damaged()
			// a copy, so that it doesn't keep the row
			return Buffer.from(bytes.subarray(BYTES_HEAD_LENGTH))
		}

		case SECRET:
			return decodeSecret(bytes)
		case SESSION: {
			const from = new SessionReader(bytes)
			const record = decodeSession(from)
			from.end()
			return record
		}

		default:
			throw damaged()
	}
}
