import type { Sql, SqlValue } from './database'

/** The types that a value can have in Postgres, which can't tell them from a list of rows. */
type Columns = Record<string, 'text' | 'bigint' | 'bytea' | 'boolean'>
type Statement = { text: string; params: SqlValue[] }
/** One row to save, or to delete if it has no values. */
type Row = { key: SqlValue[]; values?: SqlValue[] }

/** A table whose rows are only saved and deleted whole. */
export type RowTable = {
	name: string
	/** The primary key. The first column has the JID of the account. */
	keys: Columns
	columns: Columns
	/** One more statement that these changes can need, a `DELETE` of other rows. It sees everything as it was before them. */
	before?(sql: Sql, rows: Row[]): Statement | undefined
	/** Whether that deletes rows of this table, which a save before the deletion can have made. */
	hasAliases?: boolean
}

/** What to save, by table and by the key of the row. There is one change for each row, so their order doesn't matter. */
export type RowChanges = Map<RowTable, Map<string, Row>>

const textOf = (value: SqlValue) => (value instanceof Uint8Array ? Buffer.from(value).toString('hex') : String(value))

/** Notes a change. It takes the place of an earlier one of the same row. */
export const setRow = (changes: RowChanges, table: RowTable, key: SqlValue[], values?: SqlValue[]) => {
	let rows = changes.get(table)
	if (!rows) changes.set(table, (rows = new Map()))
	// no text in a database can have this character
	rows.set(key.map(textOf).join('\0'), { key, values })
}

/** Several changes as one, where the last one of a row counts. */
export const mergeRows = (all: RowChanges[]): RowChanges => {
	if (all.length === 1) return all[0]!
	const merged: RowChanges = new Map()
	for (const changes of all) {
		for (const [table, rows] of changes) for (const { key, values } of rows.values()) setRow(merged, table, key, values)
	}

	return merged
}

/** Whether some changes delete rows that earlier ones save under another key. Those can't be one statement. */
export const mustStayInOrder = (all: RowChanges[]) => {
	const saved = new Set<RowTable>()
	for (const changes of all) {
		for (const [table, rows] of changes) {
			if (!table.hasAliases) continue
			if (saved.has(table) && [...rows.values()].some(({ values }) => !values)) return true
			if ([...rows.values()].some(({ values }) => values)) saved.add(table)
		}
	}

	return false
}

const namesOf = ({ keys, columns }: RowTable) => [...Object.keys(keys), ...Object.keys(columns)]

const onConflict = ({ keys, columns }: RowTable) =>
	`ON CONFLICT (${Object.keys(keys).join(', ')}) DO UPDATE SET ` +
	Object.keys(columns)
		.map(name => `${name} = excluded.${name}`)
		.join(', ')

const savedRows = (rows: Iterable<Row>) => [...rows].flatMap(({ key, values }) => (values ? [[...key, ...values]] : []))

/** The deletions of one table. Rows that only differ in the last column of their key go together. */
const deletions = (sql: Sql, table: RowTable, rows: Iterable<Row>): Statement[] => {
	const all = [...rows]
	const groups = new Map<string, SqlValue[][]>()
	for (const { key, values } of all) {
		if (values) continue
		const group = key.slice(0, -1).map(textOf).join('\0')
		const keys = groups.get(group)
		if (keys) keys.push(key)
		else groups.set(group, [key])
	}

	const names = Object.keys(table.keys)
	const last = names.pop()!
	const before = table.before?.(sql, all)
	return [
		...(before ? [before] : []),
		...[...groups.values()].map(keys => {
			const { condition, param } = sql.among(
				last,
				keys.map(key => key[names.length]!)
			)
			const where = [...names.map(name => `${name} = ?`), condition].join(' AND ')
			return { text: `DELETE FROM ${table.name} WHERE ${where}`, params: [...keys[0]!.slice(0, -1), param] }
		})
	]
}

/** Saves the changes with one statement after the other, inside a transaction that has checked the owner. */
export const saveRows = async (sql: Sql, changes: RowChanges) => {
	for (const [table, rows] of changes) {
		for (const { text, params } of deletions(sql, table, rows.values())) await sql.run(text, params)
		await sql.insert(table.name, namesOf(table), savedRows(rows.values()), onConflict(table))
	}
}

/** Postgres takes at most 65535 parameters in a statement. */
const MAX_ROWS = 1000

/** The only change, if it saves a row and needs nothing else. */
const onlySavedRow = (changes: RowChanges) => {
	const [[table, rows] = []] = changes
	if (!table || changes.size > 1 || table.before) return undefined
	const saved = rows!.size === 1 ? savedRows(rows!.values())[0] : undefined
	return saved && { table, saved }
}

/** Whether `saveOwnedRows` can save the changes. SQLite can't change several tables in one statement. */
export const fitsOneStatement = (dialect: Sql['dialect'], changes: RowChanges) =>
	dialect === 'sqlite'
		? !!onlySavedRow(changes)
		: [...changes.values()].reduce((count, rows) => count + rows.size, 0) <= MAX_ROWS

/**
 * Saves the changes if the account still has this token, all in one statement. That is a transaction of its own, so
 * nothing has to be waited for in between.
 *
 * @returns false if someone else has the account by now. Then nothing is saved
 */
export const saveOwnedRows = async (sql: Sql, changes: RowChanges, id: string, token: string): Promise<boolean> => {
	// A takeover must wait until the statement is done. SQLite already holds the write lock.
	const owned = `FROM baileys_sql_accounts WHERE id = ? AND owner = ?${sql.dialect === 'postgres' ? ' FOR UPDATE' : ''}`
	const only = onlySavedRow(changes)
	if (only) {
		const names = namesOf(only.table)
		const rows = await sql.all(
			`INSERT INTO ${only.table.name} (${names.join(', ')}) SELECT ${names.map(() => '?').join(', ')} ${owned} ` +
				`${onConflict(only.table)} RETURNING 1`,
			[...only.saved, id, token]
		)
		return rows.length === 1
	}

	// Every part reads `account`. So each waits for the lock on that row, and does nothing after a takeover.
	const parts: Statement[] = [{ text: `SELECT id ${owned}`, params: [id, token] }]
	for (const [table, rows] of changes) {
		for (const { text, params } of deletions(sql, table, rows.values())) {
			parts.push({ text: `${text} AND EXISTS (SELECT 1 FROM account)`, params })
		}

		const saved = savedRows(rows.values())
		if (!saved.length) continue
		const types = Object.values({ ...table.keys, ...table.columns })
		// the types of the first row count for all
		const values = saved.map((_, i) => `(${types.map(type => (i ? '?' : `?::${type}`)).join(', ')})`)
		parts.push({
			text:
				`INSERT INTO ${table.name} (${namesOf(table).join(', ')}) ` +
				`SELECT changed.* FROM account, (VALUES ${values.join(', ')}) AS changed ${onConflict(table)}`,
			params: saved.flat()
		})
	}

	const all = parts.map(({ text }, i) => `${i ? `change${i}` : 'account'} AS (${text})`)
	const rows = await sql.all(
		`WITH ${all.join(', ')} SELECT 1 AS saved FROM account`,
		parts.flatMap(({ params }) => params)
	)
	return rows.length === 1
}
