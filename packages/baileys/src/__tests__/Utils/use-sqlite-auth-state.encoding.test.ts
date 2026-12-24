/**
 * The rows of a file that belongs to one account are BufferJSON, which released versions read. The store writes and
 * parses them without `BufferJSON`'s callbacks, so both have to give what `BufferJSON` gives, for any value.
 */
import Long from 'long'
import { proto } from 'protococktail'
import type { SignalDataTypeMap } from '../../Types'
import { BufferJSON } from '../../Utils/generics'
import { type NodeSqliteDatabase, sqliteDriverLoaders, useSqliteAuthState } from '../../Utils/use-sqlite-auth-state'

const TYPES: (keyof SignalDataTypeMap)[] = [
	'pre-key',
	'session',
	'sender-key',
	'sender-key-memory',
	'app-state-sync-key',
	'app-state-sync-version',
	'lid-mapping',
	'device-list',
	'tctoken',
	'identity-key',
	'message-secret'
]

const openStore = async () => {
	const Database = (await sqliteDriverLoaders[process.versions.bun ? 'bun:sqlite' : 'better-sqlite3']()) as new (
		path: string
	) => NodeSqliteDatabase
	const db = new Database(':memory:')
	const { state } = await useSqliteAuthState({ dbPath: 'unused', database: db })
	return {
		db,
		keys: state.keys,
		row: (type: string) =>
			(db.prepare('SELECT value FROM signal_keys WHERE type = ?').get(type) as { value: string } | undefined)?.value
	}
}

/** What a call gives, or that it throws. A value that can't be a row, like `undefined`, is a refusal too. */
const outcome = async (run: () => unknown) => {
	try {
		return { value: await run() }
	} catch {
		return 'fails'
	}
}

const expectSameAsBufferJson = async (store: Awaited<ReturnType<typeof openStore>>, type: string, value: unknown) => {
	// deletes the row
	if (value === null) return

	store.db.exec('DELETE FROM signal_keys')
	const expected = await outcome(() => {
		const text = JSON.stringify(value, BufferJSON.replacer)
		if (text === undefined) throw new Error('nothing to save')
		return text
	})
	const actual = await outcome(async () => {
		await store.keys.set({ [type]: { id: value } })
		return store.row(type)
	})
	const parse = (text: unknown) => (typeof text === 'string' ? JSON.parse(text) : text)
	expect(typeof actual === 'string' ? actual : parse(actual.value)).toEqual(
		typeof expected === 'string' ? expected : parse(expected.value)
	)

	if (typeof expected !== 'string' && type !== 'app-state-sync-key') {
		const { id } = await store.keys.get(type as 'session', ['id'])
		const old = JSON.parse(expected.value as string, BufferJSON.reviver)
		expect(id).toEqual(old)
		expect(Buffer.isBuffer(id)).toBe(Buffer.isBuffer(old))
	}
}

const wasm = new Uint8Array(new WebAssembly.Memory({ initial: 1 }).buffer)
wasm.set([9, 8, 7, 6, 5], 100)

const LEAVES: (() => unknown)[] = [
	() => Buffer.alloc(0),
	() => Buffer.from([1, 2, 3]),
	() => new Uint8Array([4, 5]),
	() => new Uint8Array([1, 2, 3, 4, 5]).subarray(1, 3),
	() => Buffer.from('some longer text').subarray(3, 9),
	() => wasm.subarray(100, 105),
	() => new Uint16Array([1, 2, 300]),
	() => new Float64Array([0.5]),
	() => new Uint8Array(4).buffer,
	() => ({ type: 'Buffer', data: [1, 2, 3] }),
	() => ({ type: 'Buffer', data: 'AQID' }),
	() => ({ type: 'Buffer' }),
	() => ({ type: 'other', data: 'AQID' }),
	() => ({ data: 1, type: 'x' }),
	() => ({ 0: 1, 1: 255 }),
	() => ({ 0: 1, 1: 256 }),
	() => ({ 0: 1, 2: 3 }),
	() => ({ 1: 1 }),
	() => JSON.parse('{"__proto__":{"a":1},"b":2}'),
	() => ({ toJSON: () => new Uint8Array([1]) }),
	() => ({ toJSON: () => ({ type: 'Buffer', data: 'AQID' }) }),
	() => Object.defineProperty({ a: 1 }, 'toJSON', { value: () => ({ b: 2 }) }),
	() => Object.defineProperty({ secret: Buffer.from([1]) }, 'toJSON', { value: () => ({ b: 2 }) }),
	() => new Date(0),
	() => new Map([[1, 2]]),
	() => new Long(1, 2),
	() => 10n,
	() => () => 1,
	() => Symbol('s'),
	() => undefined,
	() => null,
	() => true,
	() => NaN,
	() => Infinity,
	() => -0,
	() => 1e21,
	() => 1.5e-9,
	() => 2 ** 53,
	() => 1_700_000_000,
	() => '',
	() => '1700000000',
	() => 'a"b\\c/d\n\u0000\u2028\u2029',
	() => '\ud800',
	() => '"Buffer"',
	() => '"0":',
	() => '{"type":"Buffer","data":"AQID"}',
	() => '😀é'
]

const FIELDS = ['public', 'private', 'secret', 'timestampS', 'expiresAtS', 'token', 'timestamp', 'senderTimestamp']
const NAMES = [...FIELDS, '__proto__', 'type', 'data', '0', '1', 'a', 'é"\u2028']

/** mulberry32 */
const makeRandom = (state: number) => () => {
	state = (state + 0x6d2b79f5) >>> 0
	let t = state
	t = Math.imul(t ^ (t >>> 15), t | 1)
	t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
	return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

describe('rows of a file with one account', () => {
	it('are what BufferJSON writes and reads, for unusual values of every type', async () => {
		const store = await openStore()
		for (const type of TYPES) {
			for (const leaf of LEAVES) {
				await expectSameAsBufferJson(store, type, leaf())
				await expectSameAsBufferJson(store, type, { nested: [leaf(), { deep: leaf() }] })
				await expectSameAsBufferJson(store, type, { public: leaf(), private: Buffer.from([1]) })
				await expectSameAsBufferJson(store, type, { secret: Buffer.from([1]), timestampS: leaf(), expiresAtS: leaf() })
				await expectSameAsBufferJson(store, type, {
					token: Buffer.from([1]),
					timestamp: leaf(),
					senderTimestamp: leaf()
				})
			}
		}

		store.db.close()
	})

	it('are what BufferJSON writes and reads, for random values', async () => {
		const store = await openStore()
		const random = makeRandom(20261223)
		const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)]!
		const make = (depth: number): unknown => {
			const kind = random()
			if (depth > 3 || kind < 0.5) return pick(LEAVES)()
			const count = Math.floor(random() * 4)
			if (kind < 0.6) return Array.from({ length: count }, () => make(depth + 1))
			const out: Record<string, unknown> = {}
			for (let i = 0; i < count; i++) {
				Object.defineProperty(out, pick(NAMES), {
					value: make(depth + 1),
					enumerable: true,
					configurable: true,
					writable: true
				})
			}

			return out
		}

		for (let i = 0; i < 3_000; i++) await expectSameAsBufferJson(store, pick(TYPES), make(0))
		store.db.close()
	})

	it('are read as before when another program wrote them', async () => {
		const store = await openStore()
		for (const text of [
			'{"type":"Buffer","data":"\\/\\/79"}',
			'{"type":"Buffer","data":"AQ\\u0049D"}',
			'{ "type" : "Buffer", "data" : "AQID" }',
			'{"a":{"type":"\\u0042uffer","data":"AQID"}}',
			'{"a":{"0" : 1,"1" : 2}}',
			'{"data":"AQID","type":"Buffer"}',
			'{"type":"Buffer","data":[1,2,3]}'
		]) {
			store.db.exec('DELETE FROM signal_keys')
			store.db.prepare('INSERT INTO signal_keys (type, id, value) VALUES (?, ?, ?)').run('session', 'id', text)
			expect((await store.keys.get('session', ['id'])).id).toEqual(JSON.parse(text, BufferJSON.reviver))
		}

		store.db.close()
	})

	it('keep the timestamp of an app state key', async () => {
		const store = await openStore()
		const key = proto.Message.AppStateSyncKeyData.fromObject({
			keyData: Buffer.from([1, 2]),
			timestamp: Long.fromString('1700000000000')
		})
		await store.keys.set({ 'app-state-sync-key': { id: key } })
		const { id } = await store.keys.get('app-state-sync-key', ['id'])
		expect(proto.Message.AppStateSyncKeyData.encode(id!).finish()).toEqual(
			proto.Message.AppStateSyncKeyData.encode(key).finish()
		)
		store.db.close()
	})
})
