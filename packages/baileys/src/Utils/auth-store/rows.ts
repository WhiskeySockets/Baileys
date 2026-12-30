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

type TableMeta = {
	keyNames: string[]
	prefixKeys: string[]
	lastKey: string
	names: string[]
	types: string[]
	onConflict: string
	ownedSqliteSql: string
	ownedPgSql: string
}

const tableMetaCache = new WeakMap<RowTable, TableMeta>()

const metaOf = (table: RowTable): TableMeta => {
	let meta = tableMetaCache.get(table)
	if (meta) return meta
	const keyNames = Object.keys(table.keys)
	const colNames = Object.keys(table.columns)
	const names = [...keyNames, ...colNames]
	const types = [...Object.values(table.keys), ...Object.values(table.columns)]
	const onConflict =
		`ON CONFLICT (${keyNames.join(', ')}) DO UPDATE SET ` +
		colNames.map(name => `${name} = excluded.${name}`).join(', ')
	const insert =
		`INSERT INTO ${table.name} (${names.join(', ')}) SELECT ${names.map(() => '?').join(', ')} ` +
		'FROM baileys_sql_accounts WHERE id = ? AND owner = ?'
	meta = {
		keyNames,
		prefixKeys: keyNames.slice(0, -1),
		lastKey: keyNames[keyNames.length - 1]!,
		names,
		types,
		onConflict,
		ownedSqliteSql: `${insert} ${onConflict}`,
		ownedPgSql: `${insert} FOR UPDATE ${onConflict} RETURNING 1`
	}
	tableMetaCache.set(table, meta)
	return meta
}

const textOf = (value: SqlValue) => (value instanceof Uint8Array ? Buffer.from(value).toString('hex') : String(value))

const rowKeyOf = (key: SqlValue[]): string => {
	if (key.length === 2 && typeof key[0] === 'string' && typeof key[1] === 'string') {
		return `${key[0]}\0${key[1]}`
	}

	if (key.length === 3 && typeof key[0] === 'string' && typeof key[1] === 'string' && typeof key[2] === 'string') {
		return `${key[0]}\0${key[1]}\0${key[2]}`
	}

	if (
		key.length === 4 &&
		typeof key[0] === 'string' &&
		typeof key[1] === 'string' &&
		typeof key[2] === 'string' &&
		typeof key[3] === 'string'
	) {
		return `${key[0]}\0${key[1]}\0${key[2]}\0${key[3]}`
	}

	// no text in a database can have this character
	return key.map(textOf).join('\0')
}

/** Notes a change. It takes the place of an earlier one of the same row. */
export const setRow = (changes: RowChanges, table: RowTable, key: SqlValue[], values?: SqlValue[]) => {
	let rows = changes.get(table)
	if (!rows) changes.set(table, (rows = new Map()))
	rows.set(rowKeyOf(key), { key, values })
}

/** Several changes as one, where the last one of a row counts. */
export const mergeRows = (all: RowChanges[]): RowChanges => {
	if (all.length === 1) return all[0]!
	const merged: RowChanges = new Map()
	for (const changes of all) {
		for (const [table, rows] of changes) {
			let target = merged.get(table)
			if (!target) merged.set(table, (target = new Map()))
			for (const [id, row] of rows) target.set(id, row)
		}
	}

	return merged
}

/** Whether some changes delete rows that earlier ones save under another key. Those can't be one statement. */
export const mustStayInOrder = (all: RowChanges[]) => {
	if (all.length <= 1) return false
	let saved: Set<RowTable> | undefined
	for (const changes of all) {
		for (const [table, rows] of changes) {
			if (!table.hasAliases) continue
			let hasSaved = false
			let hasRemoved = false
			for (const { values } of rows.values()) {
				if (values) hasSaved = true
				else hasRemoved = true
			}

			if (saved?.has(table) && hasRemoved) return true
			if (hasSaved) (saved ??= new Set()).add(table)
		}
	}

	return false
}

const savedRows = (rows: Map<string, Row>) => {
	const out: SqlValue[][] = []
	for (const { key, values } of rows.values()) {
		if (!values) continue
		if (values.length === 1) {
			if (key.length === 2) out.push([key[0]!, key[1]!, values[0]!])
			else if (key.length === 3) out.push([key[0]!, key[1]!, key[2]!, values[0]!])
			else if (key.length === 4) out.push([key[0]!, key[1]!, key[2]!, key[3]!, values[0]!])
			else out.push([...key, values[0]!])
		} else {
			out.push([...key, ...values])
		}
	}

	return out
}

/** The deletions of one table. Rows that only differ in the last column of their key go together. */
const deletions = (sql: Sql, table: RowTable, rows: Map<string, Row>): Statement[] => {
	let hasDeleted = false
	for (const { values } of rows.values()) {
		if (!values) {
			hasDeleted = true
			break
		}
	}

	if (!hasDeleted && !table.before) return []
	const all = table.before ? [...rows.values()] : undefined
	const before = all ? table.before!(sql, all) : undefined
	if (!hasDeleted) return before ? [before] : []

	const groups = new Map<string, SqlValue[][]>()
	for (const { key, values } of rows.values()) {
		if (values) continue
		const group = key.length === 2 && typeof key[0] === 'string' ? key[0] : key.slice(0, -1).map(textOf).join('\0')
		const keys = groups.get(group)
		if (keys) keys.push(key)
		else groups.set(group, [key])
	}

	const { prefixKeys, lastKey } = metaOf(table)
	const out: Statement[] = before ? [before] : []
	for (const keys of groups.values()) {
		const { condition, param } = sql.among(
			lastKey,
			keys.map(key => key[prefixKeys.length]!)
		)
		const where = [...prefixKeys.map(name => `${name} = ?`), condition].join(' AND ')
		out.push({ text: `DELETE FROM ${table.name} WHERE ${where}`, params: [...keys[0]!.slice(0, -1), param] })
	}

	return out
}

/** Saves the changes with one statement after the other, inside a transaction that has checked the owner. */
export const saveRows = async (sql: Sql, changes: RowChanges) => {
	for (const [table, rows] of changes) {
		const del = deletions(sql, table, rows)
		for (let i = 0; i < del.length; i++) await sql.run(del[i]!.text, del[i]!.params)
		const saved = savedRows(rows)
		if (saved.length) {
			const meta = metaOf(table)
			await sql.insert(table.name, meta.names, saved, meta.onConflict)
		}
	}
}

/** Postgres takes at most 65535 parameters in a statement. */
const MAX_ROWS = 1000

/** The only change, if it saves a row and needs nothing else. */
const onlySavedRow = (changes: RowChanges) => {
	if (changes.size !== 1) return undefined
	const entry = changes.entries().next().value
	if (!entry) return undefined
	const [table, rows] = entry
	if (table.before || rows.size !== 1) return undefined
	const row = rows.values().next().value
	if (!row?.values) return undefined
	return { table, row }
}

/** Whether `saveOwnedRows` can save the changes. SQLite can't change several tables in one statement. */
export const fitsOneStatement = (dialect: Sql['dialect'], changes: RowChanges) => {
	if (dialect === 'sqlite') return !!onlySavedRow(changes)
	let count = 0
	for (const rows of changes.values()) count += rows.size
	return count <= MAX_ROWS
}

/**
 * Saves the changes if the account still has this token, all in one statement. That is a transaction of its own, so
 * nothing has to be waited for in between.
 *
 * @returns false if someone else has the account by now. Then nothing is saved
 */
export const saveOwnedRows = async (sql: Sql, changes: RowChanges, id: string, token: string): Promise<boolean> => {
	const only = onlySavedRow(changes)
	if (only) {
		const meta = metaOf(only.table)
		const { key, values } = only.row
		const params =
			values!.length === 1 && key.length === 2
				? [key[0]!, key[1]!, values![0]!, id, token]
				: values!.length === 1 && key.length === 3
					? [key[0]!, key[1]!, key[2]!, values![0]!, id, token]
					: [...key, ...values!, id, token]
		if (sql.runChanges) {
			return (await sql.runChanges(meta.ownedSqliteSql, params)) === 1
		}

		const rows = await sql.all(
			sql.dialect === 'postgres' ? meta.ownedPgSql : `${meta.ownedSqliteSql} RETURNING 1`,
			params
		)
		return rows.length === 1
	}

	// A takeover must wait until the statement is done. SQLite already holds the write lock.
	const owned = `FROM baileys_sql_accounts WHERE id = ? AND owner = ?${sql.dialect === 'postgres' ? ' FOR UPDATE' : ''}`
	// Every part reads `account`. So each waits for the lock on that row, and does nothing after a takeover.
	const parts: Statement[] = [{ text: `SELECT id ${owned}`, params: [id, token] }]
	for (const [table, rows] of changes) {
		for (const { text, params } of deletions(sql, table, rows)) {
			parts.push({ text: `${text} AND EXISTS (SELECT 1 FROM account)`, params })
		}

		const saved = savedRows(rows)
		if (!saved.length) continue
		const meta = metaOf(table)
		// the types of the first row count for all
		const values = saved.map((_, i) => `(${meta.types.map(type => (i ? '?' : `?::${type}`)).join(', ')})`)
		parts.push({
			text:
				`INSERT INTO ${table.name} (${meta.names.join(', ')}) ` +
				`SELECT changed.* FROM account, (VALUES ${values.join(', ')}) AS changed ${meta.onConflict}`,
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
