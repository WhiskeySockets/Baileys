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

const keyId = (key: SqlValue[]): string => {
	if (key.length === 2 && typeof key[0] === 'string' && typeof key[1] === 'string') {
		return `${key[0]}\0${key[1]}`
	}

	if (key.length === 3 && typeof key[0] === 'string' && typeof key[1] === 'string' && typeof key[2] === 'string') {
		return `${key[0]}\0${key[1]}\0${key[2]}`
	}

	return key.map(textOf).join('\0')
}

/** Notes a change. It takes the place of an earlier one of the same row. */
export const setRow = (changes: RowChanges, table: RowTable, key: SqlValue[], values?: SqlValue[]) => {
	let rows = changes.get(table)
	if (!rows) changes.set(table, (rows = new Map()))
	// no text in a database can have this character
	rows.set(keyId(key), { key, values })
}

/** Several changes as one, where the last one of a row counts. */
export const mergeRows = (all: RowChanges[]): RowChanges => {
	if (all.length === 1) return all[0]!
	const merged: RowChanges = new Map()
	for (const changes of all) {
		for (const [table, rows] of changes) {
			const target = merged.get(table)
			if (!target) {
				merged.set(table, new Map(rows))
			} else {
				for (const [id, row] of rows) target.set(id, row)
			}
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
			let hasDelete = false
			let hasSave = false
			for (const { values } of rows.values()) {
				if (values) hasSave = true
				else hasDelete = true
				if (hasSave && hasDelete) break
			}

			if (saved?.has(table) && hasDelete) return true
			if (hasSave) (saved ??= new Set()).add(table)
		}
	}

	return false
}

type TableMeta = {
	names: string[]
	namesSql: string
	keyNames: string[]
	onConflict: string
	types: string[]
	typedRowSql: string
	plainRowSql: string
	ownedSqlite: string
	ownedPostgres: string
}

const tableMetaCache = new WeakMap<RowTable, TableMeta>()

const metaOf = (table: RowTable): TableMeta => {
	let meta = tableMetaCache.get(table)
	if (meta) return meta
	const keyNames = Object.keys(table.keys)
	const colNames = Object.keys(table.columns)
	const names = [...keyNames, ...colNames]
	const namesSql = names.join(', ')
	const placeholders = names.map(() => '?').join(', ')
	const onConflict =
		`ON CONFLICT (${keyNames.join(', ')}) DO UPDATE SET ` +
		colNames.map(name => `${name} = excluded.${name}`).join(', ')
	const types = [...Object.values(table.keys), ...Object.values(table.columns)]
	const typedRowSql = `(${types.map(type => `?::${type}`).join(', ')})`
	const plainRowSql = `(${placeholders})`
	const prefix = `INSERT INTO ${table.name} (${namesSql}) SELECT ${placeholders} FROM baileys_sql_accounts WHERE id = ? AND owner = ?`
	meta = {
		names,
		namesSql,
		keyNames,
		onConflict,
		types,
		typedRowSql,
		plainRowSql,
		ownedSqlite: `${prefix} ${onConflict} RETURNING 1`,
		ownedPostgres: `${prefix} FOR UPDATE ${onConflict} RETURNING 1`
	}
	tableMetaCache.set(table, meta)
	return meta
}

/** The deletions of one table. Rows that only differ in the last column of their key go together. */
const deletions = (sql: Sql, table: RowTable, rows: Iterable<Row>): Statement[] => {
	const all = table.before ? [...rows] : undefined
	let groups: Map<string, SqlValue[][]> | undefined
	for (const { key, values } of all ?? rows) {
		if (values) continue
		const group = keyId(key.slice(0, -1))
		groups ??= new Map()
		const keys = groups.get(group)
		if (keys) keys.push(key)
		else groups.set(group, [key])
	}

	const before = table.before?.(sql, all!)
	if (!groups) return before ? [before] : []
	const { keyNames } = metaOf(table)
	const prefixLen = keyNames.length - 1
	const last = keyNames[prefixLen]!
	const result: Statement[] = before ? [before] : []
	for (const keys of groups.values()) {
		const { condition, param } = sql.among(
			last,
			keys.map(key => key[prefixLen]!)
		)
		const whereParts: string[] = []
		for (let i = 0; i < prefixLen; i++) whereParts.push(`${keyNames[i]} = ?`)
		whereParts.push(condition)
		result.push({
			text: `DELETE FROM ${table.name} WHERE ${whereParts.join(' AND ')}`,
			params: [...keys[0]!.slice(0, prefixLen), param]
		})
	}

	return result
}

/** Saves the changes with one statement after the other, inside a transaction that has checked the owner. */
export const saveRows = async (sql: Sql, changes: RowChanges) => {
	for (const [table, rows] of changes) {
		let hasDeletes = false
		const saved: SqlValue[][] = []
		for (const { key, values } of rows.values()) {
			if (values) saved.push([...key, ...values])
			else hasDeletes = true
		}

		if (hasDeletes || table.before) {
			for (const { text, params } of deletions(sql, table, rows.values())) await sql.run(text, params)
		}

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
	return { table, key: row.key, values: row.values }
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
		const text = sql.dialect === 'postgres' ? meta.ownedPostgres : meta.ownedSqlite
		const rows = await sql.all(text, [...only.key, ...only.values, id, token])
		return rows.length === 1
	}

	// A takeover must wait until the statement is done. SQLite already holds the write lock.
	const owned = `FROM baileys_sql_accounts WHERE id = ? AND owner = ?${sql.dialect === 'postgres' ? ' FOR UPDATE' : ''}`
	// Every part reads `account`. So each waits for the lock on that row, and does nothing after a takeover.
	const ctes: string[] = [`account AS (SELECT id ${owned})`]
	const params: SqlValue[] = [id, token]
	for (const [table, rows] of changes) {
		let hasDeletes = false
		let savedCount = 0
		for (const { values } of rows.values()) {
			if (values) savedCount++
			else hasDeletes = true
		}

		if (hasDeletes || table.before) {
			for (const del of deletions(sql, table, rows.values())) {
				ctes.push(`change${ctes.length} AS (${del.text} AND EXISTS (SELECT 1 FROM account))`)
				for (let i = 0; i < del.params.length; i++) params.push(del.params[i]!)
			}
		}

		if (!savedCount) continue
		const meta = metaOf(table)
		// the types of the first row count for all
		let valuesSql = meta.typedRowSql
		for (let i = 1; i < savedCount; i++) valuesSql += `, ${meta.plainRowSql}`
		ctes.push(
			`change${ctes.length} AS (INSERT INTO ${table.name} (${meta.namesSql}) ` +
				`SELECT changed.* FROM account, (VALUES ${valuesSql}) AS changed ${meta.onConflict})`
		)
		for (const { key, values } of rows.values()) {
			if (!values) continue
			for (let i = 0; i < key.length; i++) params.push(key[i]!)
			for (let i = 0; i < values.length; i++) params.push(values[i]!)
		}
	}

	const rows = await sql.all(`WITH ${ctes.join(', ')} SELECT 1 AS saved FROM account`, params)
	return rows.length === 1
}
