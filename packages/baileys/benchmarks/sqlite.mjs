// Counts what the library asks SQLite to do, through the released `useSqliteAuthState`.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Statements since the process started. `other` are those that begin and end a transaction, and settings. */
export const sql = { reads: 0, writes: 0, other: 0 }

const note = statement => {
	let [verb] = /[a-z]+/i.exec(statement)
	if (/^with$/i.test(verb)) {
		// Only the operation right after the last CTE counts, even for INSERT ... SELECT. A CTE can have the name of one.
		const tokens =
			/'[^']*'|"[^"]*"|`[^`]*`|\[[^\]]*\]|--[^\n]*|\/\*[^]*?\*\/|[(),]|\b(select|insert|update|delete|replace|values)\b/gi
		let depth = 0
		let before
		for (const [token, operation] of statement.matchAll(tokens)) {
			if (/^(--|\/\*)/.test(token)) continue
			if (token === '(') depth++
			else if (token === ')') depth--
			else if (!depth && operation && before === ')') {
				verb = operation
				break
			}

			before = token
		}
	}

	if (/^(select|values)$/i.test(verb)) sql.reads++
	else if (/^(insert|update|delete|replace)$/i.test(verb)) sql.writes++
	else sql.other++
}

const CALLS = ['get', 'all', 'run', 'values', 'raw', 'iterate']

/** The drivers of Node and Bun don't tell what they run, so their calls are counted. */
const countCalls = Database =>
	class extends Database {
		exec(text, ...parameters) {
			note(text)
			return super.exec(text, ...parameters)
		}

		prepare(text, ...parameters) {
			const statement = super.prepare(text, ...parameters)
			for (const call of CALLS) {
				const original = statement[call]
				if (!original) continue
				statement[call] = (...values) => {
					note(text)
					return original.apply(statement, values)
				}
			}

			return statement
		}
	}

const COUNTING = {
	// better-sqlite3 tells every statement itself, also those of its transactions
	'better-sqlite3': Database =>
		function (file) {
			return new Database(file, { verbose: note })
		},
	'node:sqlite': countCalls,
	'bun:sqlite': countCalls
}

/** Lets the library open its files with drivers that count. */
export const countStatements = ({ sqliteDriverLoaders }) => {
	for (const [driver, load] of Object.entries(sqliteDriverLoaders)) {
		sqliteDriverLoaders[driver] = async () => {
			const Counting = COUNTING[driver](await load())
			return function (path) {
				const database = new Counting(path)
				// the log of changes then keeps every page, so that `written` can count them
				database.exec('PRAGMA wal_autocheckpoint = 0')
				return database
			}
		}
	}
}

/** Opens an account in a new file, the way an app does. `reopen` closes the file and opens it again. */
export const openAccount = async (baileys, folder = mkdtempSync(join(tmpdir(), 'baileys-sqlite-'))) => {
	const path = join(folder, 'session.db')
	const account = await baileys.useSqliteAuthState({ dbPath: path })
	const reopen = () => {
		account.close()
		return openAccount(baileys, folder)
	}

	return { path, ...account, reopen, remove: () => rmSync(folder, { recursive: true }) }
}

/**
 * What has reached the file so far. SQLite appends every changed page to its log and marks the last one of a commit,
 * so this doesn't depend on the driver.
 */
export const written = path => {
	const total = { commits: 0, pages: 0 }
	const log = readFileSync(`${path}-wal`)
	// the file was just opened again, which starts a new log
	if (!log.length) return total
	const frame = 24 + log.readUInt32BE(8)
	for (let at = 32; at + frame <= log.length; at += frame) {
		total.pages++
		if (log.readUInt32BE(at + 4)) total.commits++
	}

	return total
}
