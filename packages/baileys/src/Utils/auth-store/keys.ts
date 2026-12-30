import { isLegacySessionRecord } from 'libsignal/session-format'
import { proto } from 'protococktail'
import { importOpenLegacyRow, normalizeStoredSenderKey } from '../../Signal/libsignal'
import type {
	KeyPair,
	LidLayout,
	LTHashState,
	MessageSecretRecord,
	SignalCreds,
	SignalDataSet,
	SignalDataTypeMap
} from '../../Types'
import { jidDecode } from '../../WABinary'
import { generateSignalPubKey } from '../crypto'
import { BufferJSON } from '../generics'
import type { ILogger } from '../logger'
import { escapeIdPart } from '../message-secret-store'
import { TC_TOKEN_INDEX_KEY } from '../tc-token-utils'
import { isStorable } from '../use-sqlite-auth-state'
import type { Sql, SqlRow, SqlValue } from './database'
import { keyPairOf } from './device'
import { notePhoneNumber, type OwnDevice } from './lid-rows'
import { senderKeyFromGo, senderKeyToGo, sessionFromGo, sessionToGo } from './records'

/** The account whose keys are read or written. */
export type KeyOwner = OwnDevice & {
	dialect: Sql['dialect']
	creds: SignalCreds
	/** Its LID as in `creds.me`. */
	lid?: string
	/** Every device that gets a record under its phone number is noted here. */
	layout: LidLayout
	logger: ILogger
}

type KeyType = keyof SignalDataTypeMap
type Found<T extends KeyType> = Map<string, SignalDataTypeMap[T]>
type Changes<T extends KeyType> = [id: string, value: SignalDataTypeMap[T] | null][]
export type Save = ((sql: Sql) => Promise<void>) & {
	/** Saves it in one statement, which also checks that the account still has this token. */
	owned?: (sql: Sql, id: string, token: string) => Promise<boolean>
}
/** One page of IDs, and where the next one starts. */
type Page = { ids: string[]; next?: SqlValue[] }

/** How one type of record is kept in the database. */
interface KeyTable<T extends KeyType> {
	read(sql: Sql, owner: KeyOwner, ids: string[]): Promise<Found<T>>
	/** Encodes the changes, so that a value nobody can store never starts a transaction. The result saves them. */
	encode(owner: KeyOwner, changes: Changes<T>): Save
	listIds(sql: Sql, owner: KeyOwner, after?: SqlValue[]): Promise<Page>
}

const PAGE_SIZE = 1000

/** Drivers return `Buffer`s or plain arrays. */
const bytesOf = (value: unknown) => {
	const bytes = value as Uint8Array
	return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

const listRows = async (
	sql: Sql,
	from: string,
	where: string,
	params: SqlValue[],
	keys: string[],
	after: SqlValue[] | undefined
): Promise<{ rows: SqlRow[]; next?: SqlValue[] }> => {
	const columns = keys.join(', ')
	const start = after ? ` AND (${columns}) > (${keys.map(() => '?').join(', ')})` : ''
	const rows = await sql.all(
		`SELECT ${columns} FROM ${from} WHERE ${where}${start} ORDER BY ${columns} LIMIT ${PAGE_SIZE}`,
		[...params, ...(after ?? [])]
	)
	const last = rows.length === PAGE_SIZE ? rows[rows.length - 1] : undefined
	return { rows, next: last && keys.map(key => last[key] as SqlValue) }
}

// ---------------------------------------------------------------------------
// Baileys' own table, for what whatsmeow has no place for
// ---------------------------------------------------------------------------

const decodeOwn = <T extends KeyType>(type: T, text: string): SignalDataTypeMap[T] => {
	const value = JSON.parse(text, BufferJSON.reviver)
	return (
		type === 'app-state-sync-key' ? proto.Message.AppStateSyncKeyData.fromObject(value) : value
	) as SignalDataTypeMap[T]
}

const readOwn = async <T = unknown>(sql: Sql, jid: string, type: KeyType, ids: string[]): Promise<Map<string, T>> => {
	if (!ids.length) return new Map()
	const { condition, param } = sql.among('id', ids)
	const rows = await sql.all(`SELECT id, value FROM baileys_sql_keys WHERE our_jid = ? AND type = ? AND ${condition}`, [
		jid,
		type,
		param
	])
	return new Map(rows.map(({ id, value }) => [id as string, decodeOwn(type, value as string) as T]))
}

const encodeOwn = (type: KeyType, changes: [id: string, value: unknown][]) => {
	const removed = changes.flatMap(([id, value]) => (value === null || value === undefined ? [id] : []))
	const saved = changes.flatMap(([id, value]) =>
		value === null || value === undefined ? [] : [[id, JSON.stringify(value, BufferJSON.replacer)]]
	)
	return async (sql: Sql, jid: string) => {
		if (removed.length) {
			const { condition, param } = sql.among('id', removed)
			await sql.run(`DELETE FROM baileys_sql_keys WHERE our_jid = ? AND type = ? AND ${condition}`, [jid, type, param])
		}

		await sql.insert(
			'baileys_sql_keys',
			['our_jid', 'type', 'id', 'value'],
			saved.map(([id, value]) => [jid, type, id!, value!]),
			'ON CONFLICT (our_jid, type, id) DO UPDATE SET value = excluded.value'
		)
	}
}

const ownTable = <T extends KeyType>(type: T): KeyTable<T> => ({
	read: (sql, { jid }, ids) => readOwn<SignalDataTypeMap[T]>(sql, jid, type, ids),
	encode: ({ jid }, changes) => {
		const save = encodeOwn(type, changes)
		return sql => save(sql, jid)
	},
	listIds: async (sql, { jid }, after) => {
		const { rows, next } = await listRows(
			sql,
			'baileys_sql_keys',
			'our_jid = ? AND type = ?',
			[jid, type],
			['id'],
			after
		)
		return { ids: rows.map(({ id }) => id as string), next }
	}
})

/** Lists the pages of one table after those of another. */
const listBoth =
	(first: KeyTable<KeyType>['listIds'], second: KeyTable<KeyType>['listIds']): KeyTable<KeyType>['listIds'] =>
	async (sql, owner, after) => {
		const [table, ...position] = after ?? [0]
		const page = await (table === 0 ? first : second)(sql, owner, position.length ? position : undefined)
		if (page.next) return { ids: page.ids, next: [table!, ...page.next] }
		return { ids: page.ids, next: table === 0 ? [1] : undefined }
	}

// ---------------------------------------------------------------------------
// Types with a table of whatsmeow, one row for each record
// ---------------------------------------------------------------------------

type Layout<T extends KeyType> = {
	table: string
	/** The column with the JID of the account. */
	account: 'our_jid' | 'jid'
	/** The other columns of the primary key. */
	keys: string[]
	columns: string[]
	/** The key columns of a record, or undefined for IDs whatsmeow would not understand. Those go to our own table. */
	toKeys(id: string): SqlValue[] | undefined
	/** Undefined for rows Baileys has no use for. */
	toId(row: SqlRow): string | undefined
	/** Throws if a row can't be read. */
	decode(row: SqlRow): SignalDataTypeMap[T] | undefined
	/** The values of the columns, or undefined if there is nothing to keep. */
	encode(value: SignalDataTypeMap[T], owner: KeyOwner): SqlValue[] | undefined
	/** Where {@link LidLayout} lists the devices with rows under a phone number. Their address is the last key. */
	listedIn?: keyof LidLayout
	/** What else has to change with the rows. It runs before they are saved. */
	before?(sql: Sql, owner: KeyOwner, saved: SqlValue[][], removed: SqlValue[][]): Promise<void>
	after?(sql: Sql, owner: KeyOwner, saved: SqlValue[][]): Promise<void>
}

const sharedTable = <T extends KeyType>(type: T, layout: Layout<T>): KeyTable<T> => {
	const { table, account, keys, columns } = layout
	const own = ownTable(type)
	const names = [account, ...keys, ...columns]
	const onConflict = `ON CONFLICT (${[account, ...keys].join(', ')}) DO UPDATE SET ${columns.map(name => `${name} = excluded.${name}`).join(', ')}`
	const insert =
		`INSERT INTO ${table} (${names.join(', ')}) SELECT ${names.map(() => '?').join(', ')} ` +
		'FROM baileys_sql_accounts WHERE id = ? AND owner = ?'
	const ownedSqliteSql = `${insert} ${onConflict}`
	const ownedPgSql = `${insert} FOR UPDATE ${onConflict} RETURNING 1`
	return {
		read: async (sql, owner, ids) => {
			const wanted = new Map<string, SqlValue[]>()
			const others: string[] = []
			for (const id of ids) {
				const key = layout.toKeys(id)
				if (key) wanted.set(id, key)
				else others.push(id)
			}

			const found: Found<T> = others.length ? await own.read(sql, owner, others) : new Map()
			if (!wanted.size) return found
			const lists = keys.map((name, i) => sql.among(name, [...new Set([...wanted.values()].map(key => key[i]!))]))
			const rows = await sql.all(
				`SELECT ${[...keys, ...columns].join(', ')} FROM ${table} WHERE ${account} = ? AND ${lists.map(list => list.condition).join(' AND ')}`,
				[owner.jid, ...lists.map(list => list.param)]
			)
			for (const row of rows) {
				const id = layout.toId(row)
				if (id === undefined || !wanted.has(id)) continue
				try {
					const value = layout.decode(row)
					if (value !== undefined) found.set(id, value)
				} catch (error) {
					// As if it did not exist, so that the contact is asked for a new session or key. The messages of these
					// errors have nothing of the record in them.
					owner.logger.warn({ type, reason: (error as Error).message }, 'ignoring a stored key that cannot be used')
					// An empty record opens nothing either, but tells that there was a key. If it was our own, all members of the
					// group need the new one.
					if (type === 'sender-key') found.set(id, new Uint8Array() as SignalDataTypeMap[T])
				}
			}

			return found
		},
		encode: (owner, changes) => {
			const saved: SqlValue[][] = []
			const removed: SqlValue[][] = []
			const others: Changes<T> = []
			for (const [id, value] of changes) {
				const key = layout.toKeys(id)
				if (!key) {
					others.push([id, value])
					continue
				}

				const encoded = value === null ? undefined : layout.encode(value, owner)
				if (!encoded) {
					removed.push(key)
					continue
				}

				saved.push([...key, ...encoded])
				if (layout.listedIn) notePhoneNumber(owner.layout, layout.listedIn, key[key.length - 1] as string)
			}

			const saveOthers = others.length ? own.encode(owner, others) : undefined
			const save: Save = async sql => {
				await saveOthers?.(sql)
				await layout.before?.(sql, owner, saved, removed)
				if (keys.length === 1 && removed.length) {
					const { condition, param } = sql.among(
						keys[0]!,
						removed.map(([key]) => key!)
					)
					await sql.run(`DELETE FROM ${table} WHERE ${account} = ? AND ${condition}`, [owner.jid, param])
				} else {
					const isRow = keys.map(name => `${name} = ?`).join(' AND ')
					for (const key of removed)
						await sql.run(`DELETE FROM ${table} WHERE ${account} = ? AND ${isRow}`, [owner.jid, ...key])
				}

				await sql.insert(
					table,
					names,
					saved.map(row => [owner.jid, ...row]),
					onConflict
				)
				await layout.after?.(sql, owner, saved)
			}

			if (saved.length === 1 && !removed.length && !saveOthers && !layout.before && !layout.after) {
				// A takeover must wait for the insert to finish. SQLite already holds the write lock.
				save.owned = async (sql, id, token) => {
					const params = [owner.jid, ...saved[0]!, id, token]
					if (sql.runChanges) {
						return (await sql.runChanges(ownedSqliteSql, params)) === 1
					}

					const rows = await sql.all(sql.dialect === 'postgres' ? ownedPgSql : `${ownedSqliteSql} RETURNING 1`, params)
					return rows.length === 1
				}
			}

			return save
		},
		listIds: listBoth(
			async (sql, { jid }, after) => {
				const { rows, next } = await listRows(sql, table, `${account} = ?`, [jid], keys, after)
				return { ids: rows.map(layout.toId).filter(id => id !== undefined), next }
			},
			(sql, owner, after) => own.listIds(sql, owner, after)
		)
	}
}

/** `user_1.5` in Baileys is `user_1:5` in Go. A status session has `_status` after it in both. */
const SESSION_ID = /^([^.:]+)\.(0|[1-9]\d*)(_status)?$/
const SESSION_ADDRESS = /^([^.:]+):(0|[1-9]\d*)(_status)?$/
const swap = (pattern: RegExp, separator: string) => (id: string) => {
	const match = pattern.exec(id)
	return match ? `${match[1]}${separator}${match[2]}${match[3] ?? ''}` : undefined
}

const toAddress = swap(SESSION_ID, ':')
const fromAddress = swap(SESSION_ADDRESS, '.')
const toAddressKeys = (id: string) => {
	const address = toAddress(id)
	return address === undefined ? undefined : [address]
}

const session = sharedTable('session', {
	table: 'whatsmeow_sessions',
	account: 'our_jid',
	keys: ['their_id'],
	columns: ['session'],
	toKeys: toAddressKeys,
	toId: row => fromAddress(row.their_id as string),
	decode: row => (row.session ? sessionFromGo(bytesOf(row.session)) : undefined),
	encode: (value, { creds, logger }) => {
		// Baileys 6.x and files from it have sessions as objects
		const record = isLegacySessionRecord(value) ? importOpenLegacyRow(value, creds) : value
		if (!record) return undefined
		const { row, dropped } = sessionToGo(record)
		if (dropped) logger.warn({ dropped }, 'left out archived sessions that whatsmeow could not read')
		return row && [row]
	},
	listedIn: 'sessions'
})

const identity = sharedTable('identity-key', {
	table: 'whatsmeow_identity_keys',
	account: 'our_jid',
	keys: ['their_id'],
	columns: ['identity'],
	toKeys: toAddressKeys,
	toId: row => fromAddress(row.their_id as string),
	decode: row => generateSignalPubKey(bytesOf(row.identity)),
	encode: value => [value.length === 33 ? value.subarray(1) : value],
	listedIn: 'sessions',
	// A fork keeps a second, post-quantum session next to the normal one. With another identity it is of no use any
	// more, and only Go would notice that by failing to send.
	before: async (sql, { jid }, saved, removed) => {
		for (const [address, key] of [...saved, ...removed]) {
			await sql.run(
				'DELETE FROM whatsmeow_sessions WHERE our_jid = ? AND their_id = ? AND NOT EXISTS ' +
					'(SELECT 1 FROM whatsmeow_identity_keys WHERE our_jid = ? AND their_id = ? AND identity = ?)',
				[jid, `${String(address)}_pq`, jid, address!, key ?? Buffer.alloc(0)]
			)
		}
	}
})

/** The columns that hold pre-key IDs accept no higher ones. */
const MAX_PRE_KEY_ID = 0xffffff

const preKey = sharedTable('pre-key', {
	table: 'whatsmeow_pre_keys',
	account: 'jid',
	keys: ['key_id'],
	columns: ['key', 'uploaded'],
	toKeys: id => (/^(0|[1-9]\d*)$/.test(id) && Number(id) <= MAX_PRE_KEY_ID ? [Number(id)] : undefined),
	toId: row => String(row.key_id),
	decode: row => {
		// A login can ask for hundreds just to see whether they exist, so the public key is computed when it is used.
		const key = row.key
		let pair: KeyPair | undefined
		return {
			private: bytesOf(key),
			get public() {
				return (pair ??= keyPairOf(key)).public
			}
		}
	},
	// Go hands out keys that are not marked as uploaded. Ours are for Baileys to upload.
	encode: value => [value.private, true],
	// The highest ID can be used up and deleted before the credentials with the next one are saved.
	after: async (sql, { jid }, saved) => {
		if (!saved.length) return
		const next = Math.max(...saved.map(([id]) => Number(id))) + 1
		await sql.run('UPDATE baileys_sql_accounts SET next_pre_key_id = ? WHERE jid = ? AND next_pre_key_id < ?', [
			next,
			jid,
			next
		])
	}
})

const SENDER_KEY_ID = /^(.+)::([^:]+)::(0|[1-9]\d*)$/s

/** Older stores keep the same states as JSON, newest last. The core's standalone decoder accepts only protobuf. */
const legacySenderKey = (stored: Uint8Array) => {
	try {
		const states: unknown = JSON.parse(Buffer.from(stored).toString(), (key, value) => {
			// Plain JSON.stringify (including bare arrays from 6.x) uses byte arrays, BufferJSON uses base64.
			if (value?.type === 'Buffer' && Array.isArray(value.data)) return Buffer.from(value.data)
			return BufferJSON.reviver(key, value)
		})
		if (Array.isArray(states)) {
			const record = proto.SenderKeyRecordStructure.fromObject({ senderKeyStates: states.reverse() })
			return proto.SenderKeyRecordStructure.encode(record).finish()
		}
	} catch {
		// A JSON parser's error can quote the record.
	}

	throw new Error('Could not read a legacy sender key')
}

const senderKey = sharedTable('sender-key', {
	table: 'whatsmeow_sender_keys',
	account: 'our_jid',
	keys: ['chat_id', 'sender_id'],
	columns: ['sender_key'],
	toKeys: id => {
		const match = SENDER_KEY_ID.exec(id)
		return match ? [match[1]!, `${match[2]}:${match[3]}`] : undefined
	},
	toId: ({ chat_id: chat, sender_id: sender }) => {
		const match = /^([^:]+):(0|[1-9]\d*)$/.exec(sender as string)
		return match ? `${String(chat)}::${match[1]}::${match[2]}` : undefined
	},
	decode: row => senderKeyFromGo(bytesOf(row.sender_key)),
	encode: value => {
		const stored = normalizeStoredSenderKey(value)
		return [senderKeyToGo(stored[0] === 0x5b ? legacySenderKey(stored) : stored)]
	},
	listedIn: 'senderKeys'
})

const appStateSyncKey = sharedTable('app-state-sync-key', {
	table: 'whatsmeow_app_state_sync_keys',
	account: 'jid',
	keys: ['key_id'],
	columns: ['key_data', 'timestamp', 'fingerprint'],
	// Baileys keeps earlier keys of the same ID as `<id>.1` to `<id>.3`, which are no IDs of WhatsApp.
	toKeys: id => {
		const bytes = Buffer.from(id, 'base64')
		return bytes.length && bytes.toString('base64') === id ? [bytes] : undefined
	},
	toId: row => bytesOf(row.key_id).toString('base64'),
	decode: row =>
		proto.Message.AppStateSyncKeyData.fromObject({
			keyData: bytesOf(row.key_data),
			fingerprint: proto.Message.AppStateSyncKeyFingerprint.decode(bytesOf(row.fingerprint)),
			timestamp: Number(row.timestamp)
		}),
	encode: value => [
		value.keyData ?? Buffer.alloc(0),
		Number(value.timestamp ?? 0),
		proto.Message.AppStateSyncKeyFingerprint.encode(value.fingerprint ?? {}).finish()
	]
})

// ---------------------------------------------------------------------------
// Types whose records are spread over several rows
// ---------------------------------------------------------------------------

/** A whole record in our own table, as opposed to what completes the rows of whatsmeow. */
const isWhole = (value: object, field: string) => field in value

type AppStateExtras = Pick<LTHashState, 'version' | 'hash' | 'chatAssignments'>

const appStateVersion: KeyTable<'app-state-sync-version'> = {
	read: async (sql, { jid }, ids) => {
		const found = await readOwn<LTHashState | AppStateExtras>(sql, jid, 'app-state-sync-version', ids)
		const { condition, param } = sql.among('name', ids)
		const versions = await sql.all(
			`SELECT name, version, hash FROM whatsmeow_app_state_version WHERE jid = ? AND ${condition}`,
			[jid, param]
		)
		const result: Found<'app-state-sync-version'> = new Map()
		for (const [name, value] of found) if (isWhole(value, 'indexValueMap')) result.set(name, value as LTHashState)
		if (!versions.length) return result
		const macs = await sql.all(
			`SELECT name, index_mac, value_mac FROM whatsmeow_app_state_mutation_macs WHERE jid = ? AND ${condition} ORDER BY version`,
			[jid, param]
		)
		for (const row of versions) {
			const name = row.name as string
			const state: LTHashState = { version: Number(row.version), hash: bytesOf(row.hash), indexValueMap: {} }
			const extras = found.get(name)
			// what Baileys added belongs to one version, and Go may have gone on since
			if (extras?.chatAssignments && extras.version === state.version && state.hash.equals(extras.hash)) {
				state.chatAssignments = extras.chatAssignments
			}

			result.set(name, state)
		}

		// Go adds a row when a value changes, so the last one counts.
		for (const { name, index_mac: index, value_mac: valueMac } of macs) {
			const state = result.get(name as string)
			if (state) state.indexValueMap[bytesOf(index).toString('base64')] = { valueMac: bytesOf(valueMac) }
		}

		return result
	},
	encode: ({ jid }, changes) => {
		const saves = changes.map(([name, state]): Save => {
			const isForGo =
				!!state &&
				// Go refuses to go on from version 0, where it expects no row
				state.version > 0 &&
				state.hash?.length === 128 &&
				Object.entries(state.indexValueMap).every(
					([index, { valueMac }]) => Buffer.from(index, 'base64').length === 32 && valueMac.length === 32
				)
			if (!isForGo) {
				const saveOwn = encodeOwn('app-state-sync-version', [[name, state]])
				return async sql => {
					await sql.run('DELETE FROM whatsmeow_app_state_version WHERE jid = ? AND name = ?', [jid, name])
					await saveOwn(sql, jid)
				}
			}

			const { version, hash, chatAssignments } = state
			const macs = new Map(
				Object.entries(state.indexValueMap).map(([index, { valueMac }]) => [index, Buffer.from(valueMac)])
			)
			const saveOwn = encodeOwn('app-state-sync-version', [
				[name, chatAssignments ? ({ version, hash, chatAssignments } satisfies AppStateExtras) : null]
			])
			return async sql => {
				await sql.run(
					'INSERT INTO whatsmeow_app_state_version (jid, name, version, hash) VALUES (?, ?, ?, ?) ' +
						'ON CONFLICT (jid, name) DO UPDATE SET version = excluded.version, hash = excluded.hash',
					[jid, name, version, hash]
				)
				await saveMacs(sql, jid, name, version, macs)
				await saveOwn(sql, jid)
			}
		})
		return async sql => {
			for (const save of saves) await save(sql)
		}
	},
	listIds: listBoth(
		async (sql, { jid }, after) => {
			const { rows, next } = await listRows(sql, 'whatsmeow_app_state_version', 'jid = ?', [jid], ['name'], after)
			return { ids: rows.map(({ name }) => name as string), next }
		},
		async (sql, { jid }, after) => {
			const { ids, next } = await ownTable('app-state-sync-version').listIds(sql, { jid } as KeyOwner, after)
			const found = await readOwn<object>(sql, jid, 'app-state-sync-version', ids)
			return { ids: ids.filter(id => isWhole(found.get(id) ?? {}, 'indexValueMap')), next }
		}
	)
}

/** With more changes than this, all MACs of a collection are written again. */
const MAX_SINGLE_MACS = 200

/** Saves only what changed: a collection can have thousands of MACs, and a patch changes a few. */
const saveMacs = async (sql: Sql, jid: string, name: string, version: number, macs: Map<string, Buffer>) => {
	const rows = await sql.all(
		'SELECT version, index_mac, value_mac FROM whatsmeow_app_state_mutation_macs WHERE jid = ? AND name = ? ORDER BY version',
		[jid, name]
	)
	const stored = new Map(rows.map(row => [bytesOf(row.index_mac).toString('base64'), bytesOf(row.value_mac)]))
	const isSame = (index: string) => {
		const [before, now] = [stored.get(index), macs.get(index)]
		return !!before && !!now && before.equals(now)
	}

	const outdated = rows.filter(row => !isSame(bytesOf(row.index_mac).toString('base64')))
	const isRewrite = outdated.length > MAX_SINGLE_MACS
	if (isRewrite) {
		await sql.run('DELETE FROM whatsmeow_app_state_mutation_macs WHERE jid = ? AND name = ?', [jid, name])
	} else {
		for (const row of outdated) {
			await sql.run(
				'DELETE FROM whatsmeow_app_state_mutation_macs WHERE jid = ? AND name = ? AND version = ? AND index_mac = ?',
				[jid, name, Number(row.version), bytesOf(row.index_mac)]
			)
		}
	}

	await sql.insert(
		'whatsmeow_app_state_mutation_macs',
		['jid', 'name', 'version', 'index_mac', 'value_mac'],
		[...macs].flatMap(([index, valueMac]) =>
			isRewrite || !isSame(index) ? [[jid, name, version, Buffer.from(index, 'base64'), valueMac]] : []
		),
		'ON CONFLICT (jid, name, version, index_mac) DO UPDATE SET value_mac = excluded.value_mac'
	)
}

/** The other JID of people who are known by phone number and by LID. Both libraries store some records under either. */
const otherJids = async (sql: Sql, { jid, lid }: KeyOwner, jids: string[]): Promise<Map<string, string>> => {
	const usersOn = (server: string) =>
		[...new Set(jids)].flatMap(jid => (jid.endsWith(`@${server}`) ? [jid.slice(0, -server.length - 1)] : []))
	const others = new Map<string, string>()
	const add = (lidUser: string, pnUser: string) => {
		others.set(`${lidUser}@lid`, `${pnUser}@s.whatsapp.net`)
		others.set(`${pnUser}@s.whatsapp.net`, `${lidUser}@lid`)
	}

	for (const [column, users] of [
		['lid', usersOn('lid')],
		['pn', usersOn('s.whatsapp.net')]
	] as const) {
		if (!users.length) continue
		const { condition, param } = sql.among(column, users)
		for (const row of await sql.all(`SELECT lid, pn FROM whatsmeow_lid_map WHERE ${condition}`, [param])) {
			add(row.lid as string, row.pn as string)
		}
	}

	const [ownPn, ownLid] = [jidDecode(jid)?.user, jidDecode(lid)?.user]
	if (ownPn && ownLid) add(ownLid, ownPn)
	return others
}

type Token = SignalDataTypeMap['tctoken']

const tokenColumns = ({ token, timestamp, senderTimestamp }: Token): SqlValue[] | undefined => {
	const issued = Number(timestamp)
	if (!token?.length || !timestamp || !Number.isSafeInteger(issued)) return undefined
	return [token, issued, senderTimestamp ?? null]
}

const TC_TOKEN_ONE_PAIR_SQL =
	'SELECT 0 AS src, their_jid, token, timestamp, sender_timestamp, NULL AS own_value ' +
	'FROM whatsmeow_privacy_tokens WHERE our_jid = ? AND (their_jid = ? OR their_jid = ?) ' +
	'UNION ALL ' +
	'SELECT 1 AS src, id AS their_jid, NULL, NULL, NULL, value AS own_value ' +
	"FROM baileys_sql_keys WHERE our_jid = ? AND type = 'tctoken' AND id = ?"

const TC_TOKEN_ONE_LID_SQL =
	'SELECT 0 AS src, their_jid, token, timestamp, sender_timestamp, NULL AS own_value ' +
	'FROM whatsmeow_privacy_tokens WHERE our_jid = ? AND ' +
	"(their_jid = ? OR their_jid = (SELECT pn || '@s.whatsapp.net' FROM whatsmeow_lid_map WHERE lid = ?)) " +
	'UNION ALL ' +
	'SELECT 1 AS src, id AS their_jid, NULL, NULL, NULL, value AS own_value ' +
	"FROM baileys_sql_keys WHERE our_jid = ? AND type = 'tctoken' AND id = ?"

const TC_TOKEN_ONE_PN_SQL =
	'SELECT 0 AS src, their_jid, token, timestamp, sender_timestamp, NULL AS own_value ' +
	'FROM whatsmeow_privacy_tokens WHERE our_jid = ? AND ' +
	"(their_jid = ? OR their_jid = (SELECT lid || '@lid' FROM whatsmeow_lid_map WHERE pn = ?)) " +
	'UNION ALL ' +
	'SELECT 1 AS src, id AS their_jid, NULL, NULL, NULL, value AS own_value ' +
	"FROM baileys_sql_keys WHERE our_jid = ? AND type = 'tctoken' AND id = ?"

const TC_TOKEN_ONE_OTHER_SQL =
	'SELECT 0 AS src, their_jid, token, timestamp, sender_timestamp, NULL AS own_value ' +
	'FROM whatsmeow_privacy_tokens WHERE our_jid = ? AND their_jid = ? ' +
	'UNION ALL ' +
	'SELECT 1 AS src, id AS their_jid, NULL, NULL, NULL, value AS own_value ' +
	"FROM baileys_sql_keys WHERE our_jid = ? AND type = 'tctoken' AND id = ?"

const tcToken: KeyTable<'tctoken'> = {
	read: async (sql, owner, ids) => {
		const jids = ids.filter(id => id !== TC_TOKEN_INDEX_KEY)
		const found: Found<'tctoken'> = new Map()
		if (jids.length === 1 && sql.dialect === 'sqlite') {
			const jid = jids[0]!
			const ownPn = jidDecode(owner.jid)?.user
			const ownLid = jidDecode(owner.lid)?.user
			let rows: SqlRow[]
			if (jid.endsWith('@lid')) {
				const user = jid.slice(0, -4)
				rows =
					ownPn && ownLid && user === ownLid
						? await sql.all(TC_TOKEN_ONE_PAIR_SQL, [owner.jid, jid, `${ownPn}@s.whatsapp.net`, owner.jid, jid])
						: await sql.all(TC_TOKEN_ONE_LID_SQL, [owner.jid, jid, user, owner.jid, jid])
			} else if (jid.endsWith('@s.whatsapp.net')) {
				const user = jid.slice(0, -15)
				rows =
					ownPn && ownLid && user === ownPn
						? await sql.all(TC_TOKEN_ONE_PAIR_SQL, [owner.jid, jid, `${ownLid}@lid`, owner.jid, jid])
						: await sql.all(TC_TOKEN_ONE_PN_SQL, [owner.jid, jid, user, owner.jid, jid])
			} else {
				rows = await sql.all(TC_TOKEN_ONE_OTHER_SQL, [owner.jid, jid, owner.jid, jid])
			}

			if (rows.length) {
				let row: SqlRow | undefined
				let mine: Token | undefined
				for (const candidate of rows) {
					if (candidate.src === 1) {
						mine = decodeOwn('tctoken', candidate.own_value as string)
					} else if (
						!row ||
						Number(candidate.timestamp) > Number(row.timestamp) ||
						(Number(candidate.timestamp) === Number(row.timestamp) && candidate.their_jid === jid)
					) {
						row = candidate
					}
				}

				if (!row) {
					if (mine) found.set(jid, mine)
				} else {
					const sent = row.sender_timestamp ?? undefined
					const senderTimestamp = sent === undefined ? mine?.senderTimestamp : Number(sent)
					found.set(jid, {
						token: bytesOf(row.token),
						timestamp: String(row.timestamp),
						...(senderTimestamp === undefined ? {} : { senderTimestamp })
					})
				}
			}
		} else if (jids.length) {
			const others = await otherJids(sql, owner, jids)
			const { condition, param } = sql.among('their_jid', [...new Set([...jids, ...others.values()])])
			const rows = await sql.all(
				`SELECT their_jid, token, timestamp, sender_timestamp FROM whatsmeow_privacy_tokens WHERE our_jid = ? AND ${condition}`,
				[owner.jid, param]
			)
			const stored = new Map(rows.map(row => [row.their_jid as string, row]))
			const own = await readOwn<Token>(sql, owner.jid, 'tctoken', jids)
			for (const id of jids) {
				// Go gives the newer one too
				const [row] = [stored.get(id), stored.get(others.get(id) ?? '')]
					.filter(candidate => candidate !== undefined)
					.sort((a, b) => Number(b.timestamp) - Number(a.timestamp))
				const mine = own.get(id)
				if (!row) {
					if (mine) found.set(id, mine)
					continue
				}

				const sent = row.sender_timestamp ?? undefined
				const senderTimestamp = sent === undefined ? mine?.senderTimestamp : Number(sent)
				found.set(id, {
					token: bytesOf(row.token),
					timestamp: String(row.timestamp),
					...(senderTimestamp === undefined ? {} : { senderTimestamp })
				})
			}
		}

		if (jids.length < ids.length) {
			// Computed, as Go adds tokens without telling the index.
			const rows = await sql.all(
				'SELECT their_jid AS id FROM whatsmeow_privacy_tokens WHERE our_jid = ? UNION ' +
					"SELECT id FROM baileys_sql_keys WHERE our_jid = ? AND type = 'tctoken'",
				[owner.jid, owner.jid]
			)
			const tracked = rows.map(({ id }) => id as string).filter(id => id !== TC_TOKEN_INDEX_KEY)
			if (rows.length) found.set(TC_TOKEN_INDEX_KEY, { token: Buffer.from(JSON.stringify(tracked)) })
		}

		return found
	},
	encode: (owner, changes) => {
		const { jid } = owner
		const saved: SqlValue[][] = []
		const removed: string[] = []
		const own: [string, Token | null][] = []
		for (const [id, value] of changes) {
			if (id === TC_TOKEN_INDEX_KEY) {
				// only that there is one, for `listIds`
				own.push([id, value && { token: Buffer.alloc(0) }])
				continue
			}

			const columns = value ? tokenColumns(value) : undefined
			if (columns) saved.push([jid, id, ...columns])
			else removed.push(id)
			own.push([id, columns ? null : value])
		}

		const saveOwn = encodeOwn('tctoken', own)
		return async sql => {
			if (removed.length) {
				const others = await otherJids(sql, owner, removed)
				const { condition, param } = sql.among('their_jid', [
					...new Set(removed.flatMap(id => [id, others.get(id) ?? id]))
				])
				await sql.run(`DELETE FROM whatsmeow_privacy_tokens WHERE our_jid = ? AND ${condition}`, [jid, param])
			}

			await sql.insert(
				'whatsmeow_privacy_tokens',
				['our_jid', 'their_jid', 'token', 'timestamp', 'sender_timestamp'],
				saved,
				'ON CONFLICT (our_jid, their_jid) DO UPDATE SET token = excluded.token, timestamp = excluded.timestamp, ' +
					'sender_timestamp = excluded.sender_timestamp'
			)
			await saveOwn(sql, jid)
		}
	},
	listIds: listBoth(
		async (sql, { jid }, after) => {
			const { rows, next } = await listRows(sql, 'whatsmeow_privacy_tokens', 'our_jid = ?', [jid], ['their_jid'], after)
			return { ids: rows.map(row => row.their_jid as string), next }
		},
		(sql, owner, after) => ownTable('tctoken').listIds(sql, owner, after)
	)
}

/**
 * The chat, sender and message of an ID that `getMessageSecretKeyId` made. Without its escapes, a part can have
 * characters that no text in Postgres can have. Then the ID counts as unknown, and the record goes to our own table.
 */
const parseSecretId = (id: string) => {
	const parts = id
		.split('_')
		.map(part => part.replace(/%([0-9a-f]{2})/g, (_, code: string) => String.fromCharCode(parseInt(code, 16))))
	return parts.length === 3 && parts.every(part => part && isStorable(part)) && secretId(parts) === id
		? (parts as [string, string, string])
		: undefined
}

const secretId = (parts: string[]) => parts.map(escapeIdPart).join('_')

type SecretExtras = Omit<MessageSecretRecord, 'secret'>

const secretConflict = 'ON CONFLICT (our_jid, chat_jid, sender_jid, message_id) DO UPDATE SET key = excluded.key'
const saveSecretWithExtras =
	'WITH saved AS (INSERT INTO whatsmeow_message_secrets (our_jid, chat_jid, sender_jid, message_id, key) ' +
	'SELECT ?, ?, ?, ?, ? FROM baileys_sql_accounts WHERE id = ? AND owner = ? FOR UPDATE ' +
	secretConflict +
	' RETURNING our_jid) ' +
	'INSERT INTO baileys_sql_keys (our_jid, type, id, value) ' +
	"SELECT our_jid, 'message-secret', ?, ? FROM saved " +
	'ON CONFLICT (our_jid, type, id) DO UPDATE SET value = excluded.value RETURNING 1'

const messageSecret: KeyTable<'message-secret'> = {
	read: async (sql, owner, ids) => {
		const found: Found<'message-secret'> = new Map()
		const stored = await readOwn<MessageSecretRecord | SecretExtras>(sql, owner.jid, 'message-secret', ids)
		const wanted = new Map<string, [string, string, string]>()
		for (const id of ids) {
			const parts = parseSecretId(id)
			if (parts) wanted.set(id, parts)
			const own = stored.get(id)
			if (own && isWhole(own, 'secret')) found.set(id, own as MessageSecretRecord)
		}

		/** Looks under these JIDs, and gives the secrets by ID. */
		const select = async (chats: string[], senders: string[], messages: string[]) => {
			const lists = [sql.among('chat_jid', chats), sql.among('sender_jid', senders), sql.among('message_id', messages)]
			const rows = await sql.all(
				'SELECT chat_jid, sender_jid, message_id, key FROM whatsmeow_message_secrets WHERE our_jid = ? AND ' +
					lists.map(list => list.condition).join(' AND '),
				[owner.jid, ...lists.map(list => list.param)]
			)
			return new Map(
				rows.map(row => [secretId([row.chat_jid, row.sender_jid, row.message_id] as string[]), bytesOf(row.key)])
			)
		}

		const columnsOf = (some: [string, string, string][]) =>
			[0, 1, 2].map(i => [...new Set(some.map(parts => parts[i]!))]) as [string[], string[], string[]]

		if (wanted.size) {
			for (const [id, secret] of await select(...columnsOf([...wanted.values()]))) {
				if (wanted.has(id)) found.set(id, { ...stored.get(id), secret })
			}
		}

		const missing = [...wanted].filter(([id]) => !found.has(id))
		if (missing.length) {
			// Go names people by the JID the message had, Baileys by one it chose.
			const [chats, senders, messages] = columnsOf(missing.map(([, parts]) => parts))
			const others = await otherJids(sql, owner, [...chats, ...senders])
			const withOthers = (jids: string[]) => [...new Set(jids.flatMap(jid => [jid, others.get(jid) ?? jid]))]
			if (others.size) {
				const secrets = await select(withOthers(chats), withOthers(senders), messages)
				const extras = await readOwn<SecretExtras>(sql, owner.jid, 'message-secret', [...secrets.keys()])
				for (const [id, [chat, sender, message]] of missing) {
					const savedAs = withOthers([chat])
						.flatMap(chat => withOthers([sender]).map(sender => secretId([chat, sender, message])))
						.find(other => secrets.has(other))
					if (savedAs) found.set(id, { ...extras.get(savedAs), secret: secrets.get(savedAs)! })
				}
			}
		}

		return found
	},
	encode: (owner, changes) => {
		const { jid } = owner
		const saved: SqlValue[][] = []
		const removed: [string, string, string][] = []
		const own: [string, unknown][] = []
		for (const [id, value] of changes) {
			const parts = parseSecretId(id)
			if (!parts) {
				own.push([id, value])
				continue
			}

			if (!value) {
				removed.push(parts)
				own.push([id, null])
				continue
			}

			const { secret, ...extras } = value
			saved.push([jid, ...parts, secret])
			own.push([id, Object.values(extras).some(extra => extra !== undefined) ? extras : null])
		}

		const saveOwn = encodeOwn('message-secret', own)
		const save: Save = async sql => {
			if (removed.length) {
				// what is deleted must not be found under the other JID later
				const others = await otherJids(
					sql,
					owner,
					removed.flatMap(([chat, sender]) => [chat, sender])
				)
				const names = (name: string) => new Set([name, others.get(name) ?? name])
				const outdated: string[] = []
				for (const [chat, sender, message] of removed) {
					for (const chatName of names(chat)) {
						for (const senderName of names(sender)) {
							outdated.push(secretId([chatName, senderName, message]))
							await sql.run(
								'DELETE FROM whatsmeow_message_secrets WHERE our_jid = ? AND chat_jid = ? AND sender_jid = ? AND message_id = ?',
								[jid, chatName, senderName, message]
							)
						}
					}
				}

				await encodeOwn(
					'message-secret',
					outdated.map(id => [id, null])
				)(sql, jid)
			}

			await sql.insert(
				'whatsmeow_message_secrets',
				['our_jid', 'chat_jid', 'sender_jid', 'message_id', 'key'],
				saved,
				secretConflict
			)
			await saveOwn(sql, jid)
		}

		// Postgres can feed the JID returned by the first insert straight into the second one.
		// A lost account returns no JID, so neither half of the record is written.
		if (owner.dialect === 'postgres' && saved.length === 1 && own.length === 1 && own[0]![1]) {
			const [messageId, extras] = own[0]!
			const text = JSON.stringify(extras, BufferJSON.replacer)
			save.owned = async (sql, id, token) => {
				const rows = await sql.all(saveSecretWithExtras, [...saved[0]!, id, token, messageId, text])
				return rows.length === 1
			}
		}

		return save
	},
	listIds: listBoth(
		async (sql, { jid }, after) => {
			const keys = ['chat_jid', 'sender_jid', 'message_id']
			const { rows, next } = await listRows(sql, 'whatsmeow_message_secrets', 'our_jid = ?', [jid], keys, after)
			return { ids: rows.map(row => secretId(keys.map(key => row[key] as string))), next }
		},
		async (sql, owner, after) => {
			const { ids, next } = await ownTable('message-secret').listIds(sql, owner, after)
			// the others only complete a row of whatsmeow
			return { ids: ids.filter(id => !parseSecretId(id)), next }
		}
	)
}

const REVERSE = '_reverse'

/** How often to try to save LIDs. Two or three rounds are enough even if other accounts save the same contacts. */
const MAX_LID_ROUNDS = 10

/**
 * The rows for some mappings. A pair is one row, so both directions always agree. Data from other stores can have several
 * phone numbers for one LID. Then the one the LID points back at counts.
 *
 * @returns the phone number by LID, and what is only known in the direction from the LID
 */
export const pairLids = (lidOf: ReadonlyMap<string, string>, pnOf: ReadonlyMap<string, string>) => {
	const pairs = new Map<string, string>()
	for (const [pn, lid] of lidOf) {
		const back = pnOf.get(lid)
		if (back === undefined || back === pn || lidOf.get(back) !== lid) pairs.set(lid, pn)
	}

	const paired = new Set(pairs.values())
	return { pairs, paired, onlyReverse: [...pnOf].filter(([lid, pn]) => !pairs.has(lid) && !paired.has(pn)) }
}

/** Shared by all accounts of the database, as in whatsmeow. */
const lidMapping: KeyTable<'lid-mapping'> = {
	read: async (sql, _, ids) => {
		const found: Found<'lid-mapping'> = new Map()
		const lids = ids.flatMap(id => (id.endsWith(REVERSE) ? [id.slice(0, -REVERSE.length)] : []))
		const pns = ids.filter(id => !id.endsWith(REVERSE))
		for (const [column, users] of [
			['lid', lids],
			['pn', pns]
		] as const) {
			if (!users.length) continue
			const { condition, param } = sql.among(column, users)
			for (const { lid, pn } of await sql.all(`SELECT lid, pn FROM whatsmeow_lid_map WHERE ${condition}`, [param])) {
				if (column === 'lid') found.set(`${String(lid)}${REVERSE}`, pn as string)
				else found.set(pn as string, lid as string)
			}
		}

		return found
	},
	encode: (_, changes) => {
		const lidOf = new Map<string, string>()
		const pnOf = new Map<string, string>()
		const removedLids: string[] = []
		const removedPns: string[] = []
		for (const [id, value] of changes) {
			const isReverse = id.endsWith(REVERSE)
			const user = isReverse ? id.slice(0, -REVERSE.length) : id
			if (value) (isReverse ? pnOf : lidOf).set(user, value)
			else (isReverse ? removedLids : removedPns).push(user)
		}

		const { pairs, paired, onlyReverse } = pairLids(lidOf, pnOf)
		/**
		 * Whether a stored row has to go. Another account can have saved other pairs since the caller read them. So next to
		 * new pairs only the rows that they replace go, and what else the caller wants to remove is left alone.
		 */
		const isOutdated = ({ lid, pn }: { lid: string; pn: string }) => {
			if (pairs.has(lid) || paired.has(pn)) return pairs.get(lid) !== pn
			return !pairs.size
		}

		const byLid = ([a]: [string, string], [b]: [string, string]) => (a < b ? -1 : 1)
		return async sql => {
			// All accounts write here, whatsmeow too. The fixed order keeps two of them from waiting for each other.
			const [lids, pns] = [
				sql.among('lid', [...removedLids, ...pairs.keys()]),
				sql.among('pn', [...removedPns, ...paired])
			]
			for (let round = 1; ; round++) {
				const stored = (await sql.all(
					`SELECT lid, pn FROM whatsmeow_lid_map WHERE ${lids.condition} OR ${pns.condition} ORDER BY lid` +
						(sql.dialect === 'postgres' ? ' FOR UPDATE' : ''),
					[lids.param, pns.param]
				)) as { lid: string; pn: string }[]
				const outdated = stored.filter(isOutdated)
				if (!outdated.length && stored.filter(({ lid, pn }) => pairs.get(lid) === pn).length === pairs.size) break
				if (round > MAX_LID_ROUNDS) throw new Error('The database did not keep the LIDs it was given')
				if (outdated.length) {
					const { condition, param } = sql.among(
						'lid',
						outdated.map(({ lid }) => lid)
					)
					await sql.run(`DELETE FROM whatsmeow_lid_map WHERE ${condition}`, [param])
				}

				// Where another account saved a row a moment ago this does nothing, and the next round replaces that row. From
				// then on nobody else can change it.
				await sql.insert('whatsmeow_lid_map', ['lid', 'pn'], [...pairs].sort(byLid), 'ON CONFLICT DO NOTHING')
			}

			// one direction alone replaces nothing
			await sql.insert('whatsmeow_lid_map', ['lid', 'pn'], onlyReverse.sort(byLid), 'ON CONFLICT DO NOTHING')
		}
	},
	listIds: async (sql, _, after) => {
		const { rows, next } = await listRows(sql, 'whatsmeow_lid_map', '1 = 1', [], ['lid', 'pn'], after)
		return { ids: rows.flatMap(({ lid, pn }) => [pn as string, `${String(lid)}${REVERSE}`]), next }
	}
}

const TABLES: { [T in KeyType]: KeyTable<T> } = {
	'pre-key': preKey,
	session,
	'sender-key': senderKey,
	'sender-key-memory': ownTable('sender-key-memory'),
	'app-state-sync-key': appStateSyncKey,
	'app-state-sync-version': appStateVersion,
	'lid-mapping': lidMapping,
	'device-list': ownTable('device-list'),
	tctoken: tcToken,
	'identity-key': identity,
	'message-secret': messageSecret
}

/** Reads records of one type. */
export const readKeys = async <T extends KeyType>(
	sql: Sql,
	owner: KeyOwner,
	type: T,
	ids: string[]
): Promise<Found<T>> => {
	// a database can't have the others
	const storable = [...new Set(ids)].filter(isStorable)
	return storable.length ? TABLES[type].read(sql, owner, storable) : new Map()
}

/** Encodes changes of any types. The result saves them, inside a transaction. */
export const encodeKeys = (owner: KeyOwner, data: SignalDataSet): Save | undefined => {
	const saves: Save[] = []
	for (const type of Object.keys(TABLES) as KeyType[]) {
		// a missing value has always been skipped by the JSON-based stores
		const records = data[type]
		if (!records) continue
		const changes = Object.entries(records).filter(([, value]) => value !== undefined)
		if (!changes.length) continue
		if (!changes.every(([id]) => isStorable(id))) {
			throw new Error(`The ID of a ${type} record has a NUL character or broken Unicode`)
		}

		saves.push((TABLES[type] as KeyTable<KeyType>).encode(owner, changes as Changes<KeyType>))
	}

	if (saves.length < 2) return saves[0]
	return async sql => {
		for (const save of saves) await save(sql)
	}
}

/** Reads one page of the IDs of a type. */
export const listKeyIds = (sql: Sql, owner: KeyOwner, type: KeyType, after?: SqlValue[]): Promise<Page> =>
	TABLES[type].listIds(sql, owner, after)

/** Deletes the keys of an account. LID mappings stay, as they belong to all accounts. */
export const clearKeys = async (sql: Sql, jid: string) => {
	for (const table of ['sessions', 'identity_keys', 'sender_keys', 'message_secrets', 'privacy_tokens']) {
		await sql.run(`DELETE FROM whatsmeow_${table} WHERE our_jid = ?`, [jid])
	}

	for (const table of ['pre_keys', 'app_state_sync_keys', 'app_state_version']) {
		await sql.run(`DELETE FROM whatsmeow_${table} WHERE jid = ?`, [jid])
	}

	await sql.run('DELETE FROM baileys_sql_keys WHERE our_jid = ?', [jid])
}
