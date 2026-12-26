// The released SQLite stores alone, with many keys at once.
import assert from 'node:assert/strict'
import { times } from './people.mjs'
import { openAccount } from './sqlite.mjs'

/** Records of about the size of a session. */
const sessions = (count, seed) => ({
	session: Object.fromEntries(times(count, index => [`${90_000_000_000 + index}_1.0`, Buffer.alloc(900, seed + index)]))
})

/** The phone number of each member of a group and their LID, which are short. */
const pairs = (count, seed) => ({
	'lid-mapping': Object.fromEntries(
		times(count, index => [`${15_550_000_000 + index}`, `${90_000_000_000 + seed + index}`])
	)
})

const load = async ({ state }, data) => {
	const [[type, values]] = Object.entries(data)
	return { [type]: await state.keys.get(type, Object.keys(values)) }
}

const plain = data =>
	Object.values(data).map(values =>
		Object.fromEntries(Object.entries(values).map(([id, value]) => [id, Buffer.from(value).toString('hex')]))
	)

const save = (make, count) => async baileys => {
	const store = await openAccount(baileys)
	return {
		file: store.path,
		prepare: round => make(count, round),
		run: data => store.state.keys.set(data),
		check: async data => assert.deepEqual(plain(await load(store, data)), plain(data)),
		close: store.remove
	}
}

/** Loads from a file that was just opened, as after a restart: SQLite has nothing of it in memory. */
const read =
	(make, count, repeats = 1) =>
	async baileys => {
		let store = await openAccount(baileys)
		const data = make(count, 0)
		await store.state.keys.set(data)
		let found
		return {
			file: store.path,
			prepare: async () => {
				store = await store.reopen()
			},
			run: async () => {
				for (let i = 0; i < repeats; i++) found = await load(store, data)
			},
			check: () => assert.deepEqual(plain(found), plain(data)),
			close: store.remove
		}
	}

export const storeCases = {
	'sqlite: save 200 sessions': save(sessions, 200),
	'sqlite: load 200 sessions': read(sessions, 200),
	'sqlite: load 1 session, 100 times': read(sessions, 1, 100),
	'sqlite: save 500 LID pairs': save(pairs, 500),
	'sqlite: load 500 LID pairs': read(pairs, 500),
	'sqlite: load 16 LID pairs, 100 times': read(pairs, 16, 100)
}
