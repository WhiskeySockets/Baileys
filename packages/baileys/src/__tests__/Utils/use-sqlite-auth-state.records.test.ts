/** What a saved record looks like in the file, for a single account. */
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { proto } from 'protococktail'
import type { SignalDataTypeMap } from '../../Types'
import { BufferJSON } from '../../Utils/generics'
import {
	type BunSqliteDatabase,
	type NodeSqliteDatabase,
	type SqliteAuthStateDriver,
	sqliteDriverLoaders,
	useSqliteAuthState
} from '../../Utils/use-sqlite-auth-state'

const available = (driver: 'node:sqlite' | 'bun:sqlite') =>
	sqliteDriverLoaders[driver]().then(
		() => true,
		() => false
	)
const DRIVERS: SqliteAuthStateDriver[] = [
	...(process.versions.bun ? [] : ['better-sqlite3' as const]),
	...((await available('node:sqlite')) ? ['node:sqlite' as const] : []),
	...((await available('bun:sqlite')) ? ['bun:sqlite' as const] : [])
]
type DatabaseClass = new (path: string) => NodeSqliteDatabase
type Session = SignalDataTypeMap['session']

const withProperty = <T extends object>(value: T, property: object) => Object.assign(value, property)
const range = Buffer.from(Array.from({ length: 256 }, (_, i) => i))

/** Everything here is a `session`, as the store doesn't look at the type. */
const VALUES: Record<string, unknown> = {
	buffer: Buffer.from([0, 1, 254, 255]),
	array: new Uint8Array([7, 8, 9]),
	'one byte': new Uint8Array([251]),
	'two bytes': Buffer.from([251, 255]),
	'every byte': range,
	'empty buffer': Buffer.alloc(0),
	'empty array': new Uint8Array(0),
	'part of a buffer': range.subarray(3, 200),
	'part of an array': new Uint8Array(range).subarray(100, 105),
	large: Buffer.alloc(300_000, 'large'),
	'buffer with toString': withProperty(Buffer.from([1, 2]), { toString: () => 'own' }),
	'buffer with data': withProperty(Buffer.from([1, 2]), { data: [3, 4] }),
	'array with data': withProperty(new Uint8Array([1, 2]), { data: [3, 4] }),
	'buffer with toJSON': withProperty(Buffer.from([1, 2]), { toJSON: () => 'own' }),
	'array with toJSON': withProperty(new Uint8Array([1, 2]), { toJSON: () => ({ own: true }) }),
	'other array': new Uint16Array([1, 2, 300]),
	nested: { a: Buffer.from('a'), b: { c: [new Uint8Array([1]), null, 'text'] }, d: undefined },
	'pair of keys': { public: range.subarray(0, 32), private: new Uint8Array(32) },
	'looks like a buffer': { type: 'Buffer', data: [1, 2, 3] },
	'looks like a saved buffer': { type: 'Buffer', data: 'AAEC' },
	'text of a saved buffer': '{"type":"Buffer","data":"AAEC"}',
	'numbered properties': { 0: 1, 1: 2 },
	unicode: { '\u00e9\u2028"\\': 'a\u0000\ud83d\ude42\ud800' },
	text: 'text',
	'empty text': '',
	list: ['0', '7'],
	zero: 0,
	no: false
}

/** Texts that this version doesn't write, but that can be in a file: from another tool, or damaged. */
const TEXTS = [
	'{"type":"Buffer","data":"AAH+/w=="}',
	'{"type":"Buffer","data":""}',
	'{"type":"Buffer","data":"}',
	'{"type":"Buffer","data":"AAH+/w=="',
	'{"type":"Buffer","data":"AAAAAA',
	'{"type":"Buffer","data":"AAH+/w=="}}',
	'{"type":"Buffer","data":"AAH+/w"}',
	'{"type":"Buffer","data":"AAH-_w=="}',
	'{"type":"Buffer","data":"A==="}',
	'{"type":"Buffer","data":"===="}',
	'{"type":"Buffer","data":"AA==AAAA"}',
	'{"type":"Buffer","data":"AAAA AAA"}',
	'{"type":"Buffer","data":"AAA\u0141"}',
	'{"type":"Buffer","data":"AAAA\nAAA"}',
	'{"type":"Buffer","data":"AAAA\u0000AAA"}',
	'{"type":"Buffer","data":"AAAA\\u0041AA"}',
	'{"type":"Buffer","data":"AAAA\\"AA"}',
	'{"type":"Buffer","data":"AA"AAAAA"}',
	'{"type":"Buffer","data":"AAAA","more":"AAAA"}',
	'{"type":"Buffer","data":"AAAA","data":"BBBB"}',
	'{"type":"Buffer","data":{"a":"AAAA"}}',
	'{"type": "Buffer", "data": "AAAA"}',
	'{"data":"AAAA","type":"Buffer"}',
	'{"0":1,"1":2}',
	'null',
	''
]

const attempt = <T>(run: () => T) => {
	try {
		return { value: run() }
	} catch {
		return 'throws'
	}
}

describe.each(DRIVERS)('SQLite records (%s)', driver => {
	const load = sqliteDriverLoaders[driver]
	let path: string
	let dir: string
	const closers: (() => void)[] = []

	beforeEach(async () => {
		dir = await fs.mkdtemp(join(tmpdir(), 'baileys-sqlite-records-'))
		path = join(dir, 'auth.db')
	})

	afterEach(async () => {
		for (const close of closers.splice(0).reverse()) close()
		await fs.rm(dir, { recursive: true, force: true })
	})

	const openKeys = async () => {
		const { state, close } = await useSqliteAuthState({ dbPath: path, driver })
		closers.push(close)
		return state.keys
	}

	/** Another connection, as another program would open it. */
	const openRaw = async () => {
		const db = new ((await load()) as DatabaseClass)(path)
		closers.push(() => (driver === 'bun:sqlite' ? (db as unknown as BunSqliteDatabase).close(true) : db.close()))
		return {
			text: (id: string) =>
				(db.prepare('SELECT value FROM signal_keys WHERE id = ?').get(id) as { value: string } | undefined)?.value,
			insert: (type: string, id: string, text: string) =>
				db.prepare('INSERT INTO signal_keys VALUES (?, ?, ?)').run(type, id, text)
		}
	}

	it('leaves accessors to the JSON serializer', async () => {
		const keys = await openKeys()
		let calls = 0
		const peer = Object.defineProperty(Buffer.from([1]), 'toJSON', {
			get: () => {
				calls++
				return () => 'custom'
			}
		})
		await keys.set({ session: { peer } })
		expect(calls).toBe(1)
		expect((await keys.get('session', ['peer'])).peer).toBe('custom')
	})

	it('have the same text as with BufferJSON, saved alone or with others', async () => {
		const keys = await openKeys()
		const raw = await openRaw()
		for (const [name, value] of Object.entries(VALUES)) {
			const session = value as Session
			const text = JSON.stringify(value, BufferJSON.replacer)
			await keys.set({ session: { alone: session } })
			await keys.set({ session: { first: session, second: session } })
			for (const id of ['alone', 'first', 'second']) expect([name, raw.text(id)]).toEqual([name, text])
			const saved = await keys.get('session', ['alone'])
			expect([name, saved.alone]).toEqual([name, JSON.parse(text, BufferJSON.reviver)])
		}

		// not computed, so that a change of BufferJSON is noticed too
		await keys.set({ session: { alone: VALUES.buffer as Session } })
		expect(raw.text('alone')).toBe('{"type":"Buffer","data":"AAH+/w=="}')
	})

	it('are read as with BufferJSON, whatever their text is', async () => {
		const keys = await openKeys()
		const raw = await openRaw()
		for (const [i, text] of TEXTS.entries()) {
			raw.insert('session', String(i), text)
			const expected = attempt(() => JSON.parse(text, BufferJSON.reviver))
			const read = await Promise.resolve(keys.get('session', [String(i)])).then(
				found => ({ value: found[i] }),
				() => 'throws'
			)
			expect([text, read]).toEqual([text, expected])
		}
	})

	it('of a type with a class get it, also if the text is only bytes', async () => {
		const keys = await openKeys()
		const raw = await openRaw()
		raw.insert('app-state-sync-key', 'key', '{"type":"Buffer","data":"AAAA"}')
		const { key } = await keys.get('app-state-sync-key', ['key'])
		expect(key).toBeInstanceOf(proto.Message.AppStateSyncKeyData)
	})

	// The cache keeps the array that was saved. Once its `buffer` was read, Bun needs twice the memory for it.
	const itBun = process.versions.bun ? it : it.skip
	itBun('are saved without reading the buffer of an array', async () => {
		const keys = await openKeys()
		let reads = 0
		const peer = new Uint8Array([1, 2, 3])
		const { buffer } = new Uint8Array([1, 2, 3])
		Object.defineProperty(peer, 'buffer', { get: () => ++reads && buffer })
		await keys.set({ session: { peer } })
		expect(reads).toBe(0)
		expect((await keys.get('session', ['peer'])).peer).toEqual(Buffer.from([1, 2, 3]))
	})
})
