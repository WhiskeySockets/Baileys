/** The bytes that `openSqliteAuthStore()` saves instead of JSON. They have to give back exactly what the JSON would. */
import { BufferJSON } from '../../Utils/generics'
import { fromStoredBytes, toStoredBytes } from '../../Utils/stored-key-codec'

const publicKey = (fill: number) => Buffer.alloc(33, fill).toString('base64')
const privateKey = (fill: number) => Buffer.alloc(32, fill).toString('base64')
const SEED = privateKey(40)

const chain = (type: number, counter: number, key?: string): Record<string, any> => ({
	chainKey: key ? { counter, key } : { counter },
	chainType: type,
	messageKeys: {}
})

const entry = (n: number, more: object = {}): Record<string, any> => ({
	registrationId: 1000 + n,
	currentRatchet: {
		ephemeralKeyPair: { pubKey: publicKey(n), privKey: privateKey(n + 1) },
		lastRemoteEphemeralKey: publicKey(n + 2),
		previousCounter: 3,
		rootKey: privateKey(n + 3)
	},
	indexInfo: {
		baseKey: publicKey(n + 4),
		baseKeyType: 2,
		closed: -1,
		used: 1_760_000_000_000,
		created: 1_760_000_000_001,
		remoteIdentityKey: publicKey(200)
	},
	_chains: { [publicKey(n)]: chain(1, 0, privateKey(n + 5)), [publicKey(n + 2)]: chain(2, 70, privateKey(n + 6)) },
	...more
})

const record = (...entries: Record<string, any>[]): Record<string, any> => ({
	_sessions: Object.fromEntries(entries.map(one => [one.indexInfo.baseKey, one])),
	version: 'v1'
})

const throughJSON = (value: unknown) => JSON.parse(JSON.stringify(value, BufferJSON.replacer), BufferJSON.reviver)

/** Reads what was saved for a value, and checks that it is the same as the JSON, also in the order of properties. */
const expectExact = (type: string, value: unknown) => {
	const stored = toStoredBytes(type, value)!
	expect(stored).toBeInstanceOf(Buffer)
	const read = fromStoredBytes(stored)
	expect(read).toEqual(throughJSON(value))
	expect(JSON.stringify(read, BufferJSON.replacer)).toBe(JSON.stringify(value, BufferJSON.replacer))
	return stored
}

describe('stored keys', () => {
	it.each<[string, Record<string, any>]>([
		['no session', { _sessions: {}, version: 'v1' }],
		['one session', record(entry(1))],
		['sessions that were closed', record(entry(1), entry(20), entry(40))],
		[
			'a pre-key that is pending',
			record(entry(1, { pendingPreKey: { preKeyId: 7, signedKeyId: 1, baseKey: publicKey(5) } }))
		],
		['no one-time key', record(entry(1, { pendingPreKey: { signedKeyId: 1, baseKey: publicKey(5) } }))],
		[
			'a one-time key that is undefined',
			record(entry(1, { pendingPreKey: { preKeyId: undefined, signedKeyId: 1, baseKey: publicKey(9) } }))
		],
		[
			'skipped messages',
			record(entry(1, { _chains: { [publicKey(1)]: { ...chain(2, 9), messageKeys: { 3: SEED, 2000: SEED } } } }))
		],
		['a limit', { ...record(entry(1)), skippedMessageKeyLimit: 2000 }],
		[
			'numbers of every size',
			record(
				...[-1, 0, 63, 64, 8191, 8192, 2 ** 31, 2 ** 48 - 1, 1 - 2 ** 48].map((used, i) => {
					const one = entry(i * 10)
					one.indexInfo.used = used
					return one
				})
			)
		]
	])('give back a session record with %s', (_, value) => {
		const stored = expectExact('session', value)
		expect(stored.length).toBeLessThan(JSON.stringify(value).length / 2)
	})

	it('have a key that is in a session record more than once only once', () => {
		// its own key is the name of a chain, the peer's key too, and the base key is the name of the session
		const once = expectExact('session', record(entry(1))).length
		const pending = expectExact(
			'session',
			record(entry(1, { pendingPreKey: { signedKeyId: 1, baseKey: publicKey(5) } }))
		)
		expect(pending.length).toBe(once + 2)
	})

	it.each<[string, (value: Record<string, any>, one: Record<string, any>) => void]>([
		['another version', value => (value.version = 'v2')],
		['another property', value => (value.more = 1)],
		['a missing property', (_, one) => delete one.indexInfo.used],
		['another order', (_, one) => (one.indexInfo = Object.fromEntries(Object.entries(one.indexInfo).reverse()))],
		['a property of its own in a chain', (_, one) => (one._chains[publicKey(1)].more = 1)],
		['toJSON()', value => (value.toJSON = () => 'own')],
		['toJSON() that is not listed', (_, one) => Object.defineProperty(one, 'toJSON', { value: () => 'own' })],
		['a limit that is not listed', value => Object.defineProperty(value, 'skippedMessageKeyLimit', { value: 5 })],
		['a class', (_, one) => Object.setPrototypeOf(one.indexInfo, { inherited: 1 })],
		['a list of sessions', value => (value._sessions = [])],
		['a list of message keys', (_, one) => (one._chains[publicKey(1)].messageKeys = [SEED])],
		['no sessions', value => (value._sessions = null)],
		['a session that is null', value => (value._sessions[publicKey(5)] = null)],
		['a name that is no key', value => (value._sessions = { x: entry(1) })],
		['a chain without a key as its name', (_, one) => (one._chains.x = chain(2, 1))],
		[
			'a chain key that is undefined',
			(_, one) => (one._chains[publicKey(1)].chainKey = { counter: 1, key: undefined })
		],
		['an index with a zero in front', (_, one) => (one._chains[publicKey(1)].messageKeys = { '01': SEED })],
		['an index that is no number', (_, one) => (one._chains[publicKey(1)].messageKeys = { x: SEED })],
		['a fraction', (_, one) => (one.registrationId = 1.5)],
		['a number as text', (_, one) => (one.registrationId = '7')],
		['NaN', (_, one) => (one.registrationId = NaN)],
		['a number that is too large', (_, one) => (one.indexInfo.used = 2 ** 48)],
		['a number that is too small', (_, one) => (one.indexInfo.used = -(2 ** 48))],
		['no number', (_, one) => (one.currentRatchet.previousCounter = undefined)],
		['a public key without its first byte', (_, one) => (one.indexInfo.remoteIdentityKey = privateKey(1))],
		['a public key that is too short', (_, one) => (one.indexInfo.remoteIdentityKey = 'BQ==')],
		[
			'keys of a wrong length that fit together',
			(value, one) => {
				const both = publicKey(5) + publicKey(1)
				one.indexInfo.baseKey = both.slice(0, 40)
				one.currentRatchet.ephemeralKeyPair.pubKey = both.slice(40)
				value._sessions = { [both.slice(0, 40)]: one }
			}
		],
		['a public key that is an object', (_, one) => (one.indexInfo.remoteIdentityKey = Object(publicKey(1)))],
		['a root key that is an object', (_, one) => (one.currentRatchet.rootKey = Object(SEED))],
		['base64 for URLs', (_, one) => (one.indexInfo.remoteIdentityKey = '_'.repeat(44))],
		['no base64', (_, one) => (one.indexInfo.remoteIdentityKey = '\u00e9'.repeat(44))],
		['a line break in a key', (_, one) => (one.indexInfo.remoteIdentityKey = publicKey(1).slice(0, 43) + '\n')],
		['a root key that is too long', (_, one) => (one.currentRatchet.rootKey = publicKey(1))],
		['a root key that is too short', (_, one) => (one.currentRatchet.rootKey = SEED.slice(4))],
		[
			'a root key with bits that belong to no byte',
			(_, one) => (one.currentRatchet.rootKey = SEED.slice(0, -2) + 'h=')
		],
		['a root key that is bytes', (_, one) => (one.currentRatchet.rootKey = Buffer.alloc(32))],
		['a pre-key that is undefined', (_, one) => (one.pendingPreKey = undefined)],
		['a pre-key without its base key', (_, one) => (one.pendingPreKey = { signedKeyId: 1 })],
		['a limit that is null', value => (value.skippedMessageKeyLimit = null)],
		[
			'more numbers than have room',
			(_, one) => {
				const keys = Array.from({ length: 33_000 }, (_, i) => [i + 64, SEED])
				one._chains[publicKey(1)].messageKeys = Object.fromEntries(keys)
			}
		]
	])('are not made of a session record with %s', (_, change) => {
		const one = entry(1)
		const value = record(one)
		expect(toStoredBytes('session', value)).toBeDefined()
		change(value, one)
		expect(toStoredBytes('session', value)).toBeUndefined()
	})

	it('give back message secrets', () => {
		const secret = Buffer.alloc(32, 7)
		for (const value of [
			{ secret },
			{ secret, timestampS: 1_760_000_000 },
			{ secret, timestampS: 1, expiresAtS: 0xffff_ffff },
			{ secret, expiresAtS: 5 },
			{ secret: new Uint8Array(secret), timestampS: undefined, expiresAtS: undefined }
		]) {
			const stored = expectExact('message-secret', value)
			expect(stored).toHaveLength(41)
			// it doesn't keep the row
			const read = fromStoredBytes(stored) as { secret: Buffer }
			stored.fill(9)
			expect(read.secret).toEqual(secret)
		}
	})

	it.each<[string, object]>([
		['another property', { secret: Buffer.alloc(32), more: 1 }],
		['another order', { timestampS: 1, secret: Buffer.alloc(32) }],
		['another length', { secret: Buffer.alloc(31) }],
		['a secret that is text', { secret: 'x'.repeat(32) }],
		['a secret with properties', { secret: Object.assign(Buffer.alloc(32), { data: [1] }) }],
		['a time of 0', { secret: Buffer.alloc(32), timestampS: 0 }],
		['a time that is too large', { secret: Buffer.alloc(32), expiresAtS: 2 ** 32 }],
		['a time that is a fraction', { secret: Buffer.alloc(32), timestampS: 1.5 }],
		['a time that is null', { secret: Buffer.alloc(32), timestampS: null }],
		['a time that is not listed', Object.defineProperty({ secret: Buffer.alloc(32) }, 'timestampS', { value: 5 })],
		['a secret that is not listed', Object.defineProperty({}, 'secret', { value: Buffer.alloc(32) })],
		['toJSON()', Object.defineProperty({ secret: Buffer.alloc(32) }, 'toJSON', { value: () => 'own' })]
	])('are not made of a message secret with %s', (_, value) => {
		expect(toStoredBytes('message-secret', value)).toBeUndefined()
	})

	it('give back bytes, as a copy', () => {
		for (const value of [Buffer.from([0, 255]), new Uint8Array([7]), Buffer.alloc(0), Buffer.alloc(9000, 1)]) {
			const stored = expectExact('sender-key', value)
			const read = fromStoredBytes(stored) as Buffer
			stored.fill(9)
			expect(read).toEqual(Buffer.from(value))
		}
	})

	it('are not made of other values', () => {
		const own = { toJSON: () => 'own' }
		const values: unknown[] = ['text', 5, null, undefined, {}, [], { _sessions: {} }, { secret: Buffer.alloc(32) }]
		values.push(
			new Uint16Array([1]),
			Object.assign(Buffer.alloc(2), own),
			Object.assign(new Uint8Array(2), { data: [1] })
		)
		for (const type of ['pre-key', 'session', 'message-secret']) {
			for (const value of type === 'message-secret' ? values.slice(0, 7) : values) {
				expect(toStoredBytes(type, value)).toBeUndefined()
			}
		}

		expect(toStoredBytes('pre-key', record(entry(1)))).toBeUndefined()
		// reading gives a class to whatever its JSON has
		expect(toStoredBytes('app-state-sync-key', Buffer.alloc(2))).toBeUndefined()
	})

	it('stay readable, as they are in files of users', () => {
		// not computed, so that a change of the format is noticed
		expect(toStoredBytes('sender-key', Buffer.from([5, 6]))!.toString('hex')).toBe('01000000020506')
		const secret = { secret: Buffer.alloc(32, 0xab), timestampS: 1, expiresAtS: 2 }
		const secretBytes = '02' + '00000001' + '00000002' + 'ab'.repeat(32)
		expect(toStoredBytes('message-secret', secret)!.toString('hex')).toBe(secretBytes)
		const session = record(entry(1, { pendingPreKey: { preKeyId: 7, signedKeyId: 1, baseKey: publicKey(5) } }))
		const numbers = ['03', '0028', '02', '00d20f', '0000', '06', '020401', '8080e682b966', '8280e682b966', '00']
		// the chains, the pre-key, no limit
		numbers.push('04', '0402000200', '06048c010200', '060e0202', '00')
		const keys = ['05'.repeat(33), '01'.repeat(33), '02'.repeat(32) + '00', '03'.repeat(33), '04'.repeat(32) + '00']
		keys.push('c8'.repeat(33), '06'.repeat(32) + '00', '07'.repeat(32) + '00')
		const stored = [...numbers, ...keys].join('')
		expect(toStoredBytes('session', session)!.toString('hex')).toBe(stored)
		expect(fromStoredBytes(Buffer.from(stored, 'hex'))).toEqual(session)
	})

	it('are refused when they are damaged', () => {
		const damaged = 'A record in the SQLite auth store is damaged'
		const session = toStoredBytes(
			'session',
			record(entry(1, { pendingPreKey: { signedKeyId: 1, baseKey: publicKey(5) } }))
		)!
		const secret = toStoredBytes('message-secret', { secret: Buffer.alloc(32) })!
		const key = toStoredBytes('identity-key', Buffer.alloc(33, 5))!
		for (const stored of [session, secret, key]) {
			for (let length = 0; length < stored.length; length++) {
				expect(() => fromStoredBytes(stored.subarray(0, length))).toThrow(damaged)
			}

			expect(() => fromStoredBytes(Buffer.concat([stored, Buffer.alloc(1)]))).toThrow(damaged)
			expect(() => fromStoredBytes(Buffer.concat([stored, Buffer.alloc(33)]))).toThrow(damaged)
		}

		for (const first of [0, 4, 123, 255]) expect(() => fromStoredBytes(Buffer.from([first, 1]))).toThrow(damaged)
		// the name of the session is a key that was not written yet, and the bytes of that key are missing
		const numbersEnd = 3 + session.readUInt16BE(1)
		const unknown = Buffer.concat([session.subarray(0, numbersEnd), session.subarray(numbersEnd + 33)])
		unknown[4] = 2
		expect(() => fromStoredBytes(unknown)).toThrow(damaged)
		// one number more than the record has
		const more = Buffer.concat([session.subarray(0, numbersEnd), Buffer.alloc(1), session.subarray(numbersEnd)])
		more.writeUInt16BE(numbersEnd - 2, 1)
		expect(() => fromStoredBytes(more)).toThrow(damaged)
		// so many sessions, or message keys in the only chain of a session, that reading them would not end
		const many = [254, 255, 255, 255, 255, 255, 31]
		const upToTheKeys = [2, 0, 0, 2, 2, 0, 2, 0, 0, 0, 0, 2, 2, 2, 0, 0, 0]
		for (const numbers of [many, [...upToTheKeys, ...many]]) {
			const endless = Buffer.concat([Buffer.from([3, 0, numbers.length, ...numbers]), Buffer.alloc(3 * 33)])
			expect(() => fromStoredBytes(endless)).toThrow(damaged)
		}
	})
})
