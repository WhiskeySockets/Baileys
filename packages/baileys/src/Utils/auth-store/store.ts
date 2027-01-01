import { Boom } from '@hapi/boom'
import { randomUUID } from 'crypto'
import {
	type AuthenticationCreds,
	DisconnectReason,
	type LidLayout,
	type SignalDataSet,
	type SignalDataType,
	type SignalDataTypeMap,
	type SignalKeyStore
} from '../../Types'
import { initAuthCreds } from '../auth-utils'
import { describeError } from '../describe-error'
import { delay } from '../generics'
import { makeLockManager } from '../lock-manager'
import type { ILogger } from '../logger'
import type { AuthStore, AuthStoreState } from '../open-auth-store'
import { isStorable } from '../use-sqlite-auth-state'
import type { Sql, SqlDatabase, SqlRow, SqlValue, TransactionOptions } from './database'
import {
	addDevice,
	addressOf,
	applyCatchUp,
	bytesOf,
	catchUp,
	credsFromDevice,
	decodeCreds,
	deleteDevice,
	deviceMatches,
	encodeCreds,
	hasDevice,
	isPaired,
	sameDevice,
	type SavedCreds,
	saveDevice,
	snapshotCreds
} from './device'
import { importLids, readAll } from './import'
import { clearKeys, encodeKeys, type KeyOwner, listKeyIds, readKeys, type Save, saveWith } from './keys'
import { addPhoneAddress, moveAllToLid } from './lid-rows'
import { fitsOneStatement, mergeRows, mustStayInOrder, type RowChanges, saveOwnedRows, saveRows } from './rows'
import { isOnlyOurs, prepareSchema } from './schema'

type LockedRow = { id: string; jid: string | null; owner: string; next_pre_key_id: number }
type AccountRow = LockedRow & { creds: string }

/** One socket's right to write. Only the last one of a state has it. */
type Claim = {
	onReplaced?: (error: Error) => void
	/** Set once another socket or process has the account. */
	error?: Error
	/** Whether what the socket before this one knew about its groups still has to go. */
	mustReset: boolean
}

/** What `account()` opened. */
type Handle = {
	/** The account's row, and the JID of its device once it is saved. */
	id: string
	jid?: string
	/** In the row while this handle has the account. Everyone who opens the account puts their own there. */
	token: string
	/** Takes the place of the token with the next save, see `expectLate`. */
	nextToken?: string
	order: number
	/** Whether something could not be saved, such as that a group needs a new key because a member left. */
	hasLostChanges?: boolean
	creds: AuthenticationCreds
	owner?: KeyOwner
	layout: LidLayout
	isReadOnly: boolean
	/** The private identity key as it was read, which tells a device from a later one with the same JID. */
	identity: Buffer
	claim: Claim
	closed?: Error
	/** Credentials that are being saved, also while that waits for the database to come back. */
	credsSaves: Set<Promise<void>>
	/** The last ones to save, so that a later try saves neither older ones nor what changed after closing. */
	latestCreds?: SavedCreds
	/** Those of them that the database has. If they aren't the latest ones, closing saves these again. */
	savedCreds?: SavedCreds
	/** Whether the app wanted to save credentials that were incomplete, so that `latestCreds` are older ones. */
	hasIncompleteCreds?: boolean
	/** Why it could not be made ready for whatsmeow when the store closed. */
	failure?: unknown
	/** Runs after everything that was started before. */
	inOrder<T>(work: () => Promise<T>): Promise<T>
	/** The same for rows. Those that are started together are saved together. */
	saveInOrder(handle: Handle, rows: RowChanges): Promise<void>
	/** The same for keys, which are read in a few statements then. */
	readInOrder(handle: Handle, type: SignalDataType, ids: string[]): Promise<Map<string, unknown>>
}

/** In the row instead of a token when an account was closed with everything saved, or never opened. */
const RELEASED = ''

/** How long to wait before the next try when the database could not be reached, for what must not be given up at once. */
const RETRIES_MS = [250, 1000, 3000]

const replacedError = (reason: string) => new Boom(reason, { statusCode: DisconnectReason.connectionReplaced })

const takenError = () =>
	new Error('This store already has an account with this ID, or this device. Delete it there to copy it again.')

const storeClosedError = () => new Error('This auth store is closed')

const readOnlyError = () => new Error('This account was opened with `readOnly`, so nothing can be saved')

const assertAccountId = (id: string) => {
	if (typeof id !== 'string' || id === '' || !isStorable(id)) {
		throw new Error('The account ID must be a non-empty string of valid Unicode without NUL characters')
	}
}

const forUpdate = (sql: Sql) => (sql.dialect === 'postgres' ? ' FOR UPDATE' : '')

/** The row of an account, by its name or by the JID of its device. Writers lock it until commit. */
const findRow = async (sql: Sql, id: string, lock = true): Promise<AccountRow | undefined> => {
	const rows = await sql.all(
		'SELECT id, jid, owner, next_pre_key_id, creds FROM baileys_sql_accounts WHERE id = ? OR jid = ? ORDER BY id' +
			(lock ? forUpdate(sql) : ''),
		[id, id]
	)
	return (rows.find(row => row.id === id) ?? rows[0]) as AccountRow | undefined
}

const readDevice = async (sql: Sql, jid: string) =>
	(await sql.all('SELECT * FROM whatsmeow_device WHERE jid = ?', [jid]))[0]

/** Everything else that opening an account reads. The device is in the first row, which is always there. */
const PG_OPEN_READS_SQL =
	'SELECT d.*, r.src, r.val, r.bytes FROM (' +
	'SELECT 0 AS src, CAST(MAX(key_id) AS TEXT) AS val, NULL AS bytes FROM whatsmeow_pre_keys WHERE jid = ? ' +
	'UNION ALL SELECT 1 AS src, NULL AS val, key_id AS bytes FROM whatsmeow_app_state_sync_keys WHERE jid = ? ' +
	'UNION ALL SELECT 2 AS src, name AS val, NULL AS bytes FROM (SELECT name FROM whatsmeow_app_state_version WHERE jid = ? LIMIT 1) v ' +
	"UNION ALL SELECT 3 AS src, '1' AS val, NULL AS bytes FROM whatsmeow_version JOIN baileys_sql_version ON made_at = whatsmeow_version.version " +
	"UNION ALL SELECT 4 AS src, '1' AS val, NULL AS bytes FROM (SELECT 1 FROM whatsmeow_sender_keys WHERE our_jid = ? AND sender_id = ? LIMIT 1) m " +
	"UNION ALL SELECT 5 AS src, their_id AS val, NULL AS bytes FROM whatsmeow_sessions WHERE our_jid = ? AND their_id <> ? AND replace(their_id, '_1:', '') = their_id " +
	"UNION ALL SELECT 6 AS src, their_id AS val, NULL AS bytes FROM whatsmeow_identity_keys WHERE our_jid = ? AND their_id <> ? AND replace(their_id, '_1:', '') = their_id " +
	"UNION ALL SELECT 7 AS src, sender_id AS val, NULL AS bytes FROM (SELECT DISTINCT sender_id FROM whatsmeow_sender_keys WHERE our_jid = ? AND sender_id <> ? AND replace(sender_id, '_1:', '') = sender_id) s" +
	') r LEFT JOIN whatsmeow_device d ON r.src = 0 AND d.jid = ?'

const loadPostgresOpenReads = async (sql: Sql, jid: string) => {
	const address = addressOf(jid)
	const rows = await sql.all(PG_OPEN_READS_SQL, [
		...[jid, jid, jid],
		...[jid, address, jid, address, jid, address, jid, address],
		jid
	])
	let device: SqlRow | undefined
	let highestId = 0
	const keyIds: string[] = []
	let hasVersion = false
	let onlyOurs = false
	let movedOwnSenderKey = false
	const found: [Map<string, string[]>, Map<string, string[]>, Map<string, string[]>] = [new Map(), new Map(), new Map()]
	for (const row of rows) {
		const src = Number(row.src)
		if (src === 0) {
			if (row.jid) device = row
			// a driver can also give `undefined` for NULL
			highestId = Number(row.val ?? 0)
		} else if (src === 1) {
			keyIds.push(bytesOf(row.bytes).toString('base64'))
		} else if (src === 2) {
			hasVersion = true
		} else if (src === 3) {
			onlyOurs = true
		} else if (src === 4) {
			movedOwnSenderKey = true
		} else {
			addPhoneAddress(found[src - 5]!, row.val as string)
		}
	}

	return { device, highestId, keyIds, hasVersion, onlyOurs, movedOwnSenderKey, found }
}

const accountRowOf = (row: SqlRow): AccountRow => ({
	id: row._a_id as string,
	jid: row._a_jid as string | null,
	owner: row._a_owner as string,
	next_pre_key_id: Number(row._a_next_pre_key_id),
	creds: row._a_creds as string
})

/** What an account is opened from. */
type Opened = {
	row?: AccountRow
	device?: SqlRow
	/** The rest, if it was read in the same go. */
	reads?: Awaited<ReturnType<typeof loadPostgresOpenReads>>
}

/** The row of an account and its device. Writers lock the row until commit. */
const readAccount = async (sql: Sql, id: string, lock: boolean): Promise<Opened> => {
	if (lock && sql.dialect === 'postgres') {
		// Only a statement that starts once the row is locked sees all that the owner before saved. In one statement that
		// waits for the lock, Postgres reads the row again after the wait, but not the device that is joined to it.
		const row = await findRow(sql, id)
		if (!row?.jid) return { row, device: await readDevice(sql, id) }
		const reads = await loadPostgresOpenReads(sql, row.jid)
		return { row, device: reads.device, reads }
	}

	const rows = await sql.all(
		'SELECT a.id AS _a_id, a.jid AS _a_jid, a.owner AS _a_owner, a.next_pre_key_id AS _a_next_pre_key_id, ' +
			'a.creds AS _a_creds, d.* FROM baileys_sql_accounts a ' +
			'LEFT JOIN whatsmeow_device d ON d.jid = a.jid WHERE a.id = ? OR a.jid = ? ORDER BY a.id',
		[id, id]
	)
	const found = rows.find(row => row._a_id === id) ?? rows[0]
	if (!found?._a_jid) {
		const device = await readDevice(sql, id)
		if (!found) return { device }
		return { row: accountRowOf(found), device }
	}

	return { row: accountRowOf(found), device: found.jid ? found : undefined }
}

/** Locks the row of an account until commit. Throws if someone else has the account by now. */
const lockAccount = async (sql: Sql, handle: Handle): Promise<LockedRow> => {
	const [row] = (await sql.all(
		`SELECT id, jid, owner, next_pre_key_id FROM baileys_sql_accounts WHERE id = ?${forUpdate(sql)}`,
		[handle.id]
	)) as LockedRow[]
	const { token, nextToken } = handle
	if (!row || (row.owner !== token && row.owner !== nextToken)) {
		throw replacedError(
			row ? 'Another process or socket has opened this account' : 'This account was deleted from the database'
		)
	}

	if (nextToken) await sql.run('UPDATE baileys_sql_accounts SET owner = ? WHERE id = ?', [nextToken, row.id])
	return row
}

/** Call this after the commit that follows `lockAccount`. */
const useNextToken = (handle: Handle) => {
	handle.token = handle.nextToken ?? handle.token
	handle.nextToken = undefined
}

const isReplaced = (error: unknown) =>
	(error as Partial<Boom>).output?.statusCode === (DisconnectReason.connectionReplaced as number)

/**
 * Call this when a save failed. Without an answer it can still take effect later. A single statement must find another
 * token then. And after a transaction, the next save must be one too: that takes the lock first, so it sees what the late
 * COMMIT saved, while a single statement would miss rows that it has to delete.
 */
const expectLate = (db: SqlDatabase, handle: Handle, error: unknown) => {
	// the row can have the one that is set already
	if (!isReplaced(error) && db.isUnclear?.(error)) handle.nextToken ??= randomUUID()
}

type RowSave = { handle: Handle; rows: RowChanges; failure?: { error: unknown } }

/** Saves each on its own, until the database is locked or away. The others would only wait for the same. */
const saveEach = async (db: SqlDatabase, saves: RowSave[]) => {
	let failure: RowSave['failure']
	for (const save of saves) {
		if (failure) {
			save.failure = failure
			continue
		}

		await saveTogether(db, [save])
		const error = save.failure?.error
		if (error && !isReplaced(error) && !db.isRefusal(error)) failure = save.failure
	}
}

/** Saves some rows with one commit. If the database refuses the rows of one save, the others are saved without it. */
const saveTogether = async (db: SqlDatabase, saves: RowSave[]): Promise<void> => {
	if (saves.length === 1) {
		const save = saves[0]!
		const { handle, rows } = save
		try {
			if (!handle.nextToken && fitsOneStatement(db.dialect, rows)) {
				if (await db.autocommit(sql => saveOwnedRows(sql, rows, handle.id, handle.token))) return
				save.failure = { error: replacedError('Another process or socket has this account, or it was deleted') }
				return
			}

			await db.transaction(async sql => {
				await lockAccount(sql, handle)
				await saveRows(sql, rows)
			})
			useNextToken(handle)
		} catch (error) {
			expectLate(db, handle, error)
			save.failure = { error }
		}

		return
	}

	if (mustStayInOrder(saves.map(({ rows }) => rows))) {
		await saveEach(db, saves)
		return
	}

	const byHandle = new Map<Handle, RowChanges[]>()
	for (const { handle, rows } of saves) {
		const some = byHandle.get(handle)
		if (some) some.push(rows)
		else byHandle.set(handle, [rows])
	}

	const all = [...byHandle].map(([handle, some]) => ({ handle, rows: mergeRows(some) }))
	const first = all[0]!
	const isOneStatement = all.length === 1 && !first.handle.nextToken && fitsOneStatement(db.dialect, first.rows)
	let replaced: Map<Handle, unknown> | undefined
	try {
		if (isOneStatement) {
			if (await db.autocommit(sql => saveOwnedRows(sql, first.rows, first.handle.id, first.handle.token))) return
			;(replaced ??= new Map()).set(
				first.handle,
				replacedError('Another process or socket has this account, or it was deleted')
			)
		} else {
			await db.transaction(async sql => {
				replaced?.clear()
				for (const { handle, rows } of all) {
					try {
						await lockAccount(sql, handle)
					} catch (error) {
						if (!isReplaced(error)) throw error
						;(replaced ??= new Map()).set(handle, error)
						continue
					}

					await saveRows(sql, rows)
				}
			})
			for (const { handle } of all) if (!replaced?.has(handle)) useNextToken(handle)
		}

		if (replaced?.size) {
			for (const save of saves) if (replaced.has(save.handle)) save.failure = { error: replaced.get(save.handle) }
		}
	} catch (error) {
		for (const { handle } of all) if (!replaced?.has(handle)) expectLate(db, handle, error)
		if (!db.isRefusal(error)) {
			for (const save of saves) save.failure = { error }
			return
		}

		await saveEach(db, saves)
	}
}

type KeyRead = {
	handle: Handle
	type: SignalDataType
	ids: string[]
	found: Map<string, unknown>
	failure?: { error: unknown }
}

/** Reads some keys, those of one type with one statement. Several connections can do that at the same time. */
const readTogether = async (db: SqlDatabase, reads: KeyRead[]): Promise<void> => {
	const batches: { handle: Handle; type: SignalDataType; ids: Set<string>; some: KeyRead[] }[] = []
	for (const read of reads) {
		const { handle, type, ids } = read
		// who asks for the same key gets a value of their own, as they may change it
		const batch = batches.find(
			batch => batch.handle === handle && batch.type === type && !ids.some(id => batch.ids.has(id))
		)
		if (batch) {
			batch.some.push(read)
			for (const id of ids) batch.ids.add(id)
		} else {
			batches.push({ handle, type, ids: new Set(ids), some: [read] })
		}
	}

	const runBatch = async ({ handle: { owner }, type, ids, some }: (typeof batches)[number]) => {
		if (!owner) return
		try {
			const found = await db.autocommit(sql => readKeys(sql, owner, type, [...ids]))
			for (const read of some) {
				for (const id of read.ids) if (found.has(id)) read.found.set(id, found.get(id))
			}
		} catch (error) {
			let failure: KeyRead['failure'] = some.length === 1 || db.isTemporary?.(error) ? { error } : undefined
			for (const read of some) {
				if (!failure) await readTogether(db, [read])
				// as in `saveEach`
				else read.failure = failure
				if (read.failure && db.isTemporary?.(read.failure.error)) failure = read.failure
			}
		}
	}

	const MAX_CONCURRENT_READS = 2
	let next = 0
	const worker = async () => {
		while (next < batches.length) await runBatch(batches[next++]!)
	}

	const workers = Math.min(MAX_CONCURRENT_READS, batches.length)
	if (workers === 1) await worker()
	else await Promise.all(Array.from({ length: workers }, worker))
}

const makeQueue = (db: SqlDatabase): Pick<Handle, 'inOrder' | 'saveInOrder' | 'readInOrder'> => {
	let last: Promise<unknown> = Promise.resolve()
	/** The group that what is started now still joins. */
	let group: { run: unknown; items: unknown[]; done: Promise<void> } | undefined
	const inOrder = <T>(work: () => Promise<T>): Promise<T> => {
		group = undefined
		const result = last.then(work)
		last = result.catch(() => {})
		return result
	}

	// An app can write to many chats at once, and then their sessions are read and change at almost the same time, but
	// each in its own call. So this waits until no promise callback is left to run. Whatever else is started ends the group.
	const inGroup = <T>(run: (items: T[]) => Promise<void>, item: T): Promise<void> => {
		if (group?.run !== run) {
			const items: T[] = []
			const done = inOrder(async () => {
				await new Promise<void>(resolve => process.nextTick(resolve))
				if (group?.items === items) group = undefined
				await run(items)
			})
			group = { run, items, done }
		}

		group.items.push(item)
		return group.done
	}

	const saveAll = async (saves: RowSave[]) => {
		await saveTogether(db, saves)
		// before anything that was started later
		for (const { failure, handle } of saves) if (failure) handle.hasLostChanges = true
	}

	const readEach = (reads: KeyRead[]) => readTogether(db, reads)

	return {
		inOrder,
		saveInOrder: async (handle, rows) => {
			const save: RowSave = { handle, rows }
			await inGroup(saveAll, save)
			if (save.failure) throw save.failure.error
		},
		readInOrder: async (handle, type, ids) => {
			const read: KeyRead = { handle, type, ids, found: new Map() }
			await inGroup(readEach, read)
			if (read.failure) throw read.failure.error
			return read.found
		}
	}
}

/**
 * Whether what is saved about our own keys for group messages still holds. If a member leaves a group, it needs a new
 * key. Whoever is connected hears of that, so nobody else may have been since the account was closed: not whatsmeow,
 * which doesn't replace keys, and no socket that was replaced or stopped before it had saved the change.
 */
const canKeepOwnSenderKeys = async (sql: Sql, owner: string, { jid, lid }: Pick<KeyOwner, 'jid' | 'lid'>) => {
	if (owner !== RELEASED || !(await isOnlyOurs(sql))) return false
	if (!lid) return true
	// two keys of a group would become one, and only one of them is known to the members
	const moved = await sql.all(
		'SELECT 1 AS found FROM whatsmeow_sender_keys WHERE our_jid = ? AND sender_id = ? LIMIT 1',
		[jid, addressOf(jid)]
	)
	return moved.length === 0
}

/** Forgets our own keys for group messages, and who has them. The next message to each group makes a new one. */
const forgetOwnSenderKeys = async (sql: Sql, { jid, lid }: Pick<KeyOwner, 'jid' | 'lid'>) => {
	const { condition, param } = sql.among('sender_id', [jid, ...(lid ? [lid] : [])].map(addressOf))
	await sql.run(`DELETE FROM whatsmeow_sender_keys WHERE our_jid = ? AND ${condition}`, [jid, param])
	await sql.run("DELETE FROM baileys_sql_keys WHERE our_jid = ? AND type = 'sender-key-memory'", [jid])
}

export const makeAuthStore = async (db: SqlDatabase, logger: ILogger): Promise<AuthStore> => {
	const { hasKyberState } = await prepareSchema(db)
	const opening = makeLockManager()
	// a file has one writer anyway, so all accounts can share its transactions
	const sqliteQueue = db.dialect === 'sqlite' ? makeQueue(db) : undefined
	/** The handles that can write, or still have to save something after they were closed, by the ID of the row. */
	const open = new Map<string, Handle>()
	// An open by JID and one by name take different local locks. Record their order while the row is still
	// locked, as two Postgres connections may deliver COMMIT replies in the opposite order.
	let order = 0
	const latest = new Map<string, number>()
	const isLatest = ({ id, order }: { id: string; order: number }) => {
		if ((latest.get(id) ?? 0) > order) return false
		latest.set(id, order)
		return true
	}

	/** Those that may still have to be made ready for whatsmeow. */
	const handles = new Set<Handle>()
	/** What was started for the whole store, not for one handle. */
	const calls = new Set<Promise<unknown>>()
	let isStoreClosed = false
	let closing: Promise<void> | undefined

	const assertStoreOpen = () => {
		if (isStoreClosed) throw storeClosedError()
	}

	/** Tells the socket that it must not go on, once. */
	const endClaim = (claim: Claim, error: Error) => {
		if (claim.error) return
		claim.error = error
		try {
			claim.onReplaced?.(error)
		} catch (err) {
			logger.warn({ err: describeError(err) }, 'a listener for a replaced account failed')
		}
	}

	const forget = (handle: Handle) => {
		if (open.get(handle.id) === handle) open.delete(handle.id)
		handles.delete(handle)
	}

	/** Forgets a handle that can't be used any more, or each reconnect without `close()` would keep the old socket. */
	const letGo = async (handle: Handle) => {
		if (open.get(handle.id) === handle) open.delete(handle.id)
		// a store that closes meanwhile waits for what the handle had begun
		await Promise.allSettled(handle.credsSaves)
		await handle.inOrder(async () => {})
		handles.delete(handle)
	}

	/** Ends the use of a handle whose account someone else has, or that is gone. */
	const refuse = (handle: Handle, error: Error) => {
		if (handle.claim.error) return
		endClaim(handle.claim, error)
		void letGo(handle)
	}

	const ownerOf = (jid: string, creds: AuthenticationCreds, layout: LidLayout): KeyOwner => ({
		jid,
		address: addressOf(jid),
		creds,
		lid: creds.me?.lid,
		layout,
		logger
	})

	/** Tells the socket if this error says that someone else has the account. */
	const noteReplaced = (handle: Handle, error: unknown) => {
		if (isReplaced(error)) refuse(handle, error as Boom)
	}

	/** Runs a change of an account, unless someone else has it by now. */
	const change = async (
		handle: Handle,
		work: (sql: Sql, row: LockedRow) => Promise<void>,
		options?: TransactionOptions
	) => {
		try {
			await db.transaction(async sql => work(sql, await lockAccount(sql, handle)), options)
			useNextToken(handle)
		} catch (error) {
			noteReplaced(handle, error)
			expectLate(db, handle, error)
			// whoever took the account here may have said so first, and callers look for that error
			throw isReplaced(error) ? handle.claim.error : error
		}
	}

	/** Gives false if a transaction has to find out why nothing, or not everything, was saved. */
	const saveAtOnce = async (handle: Handle, atOnce: (sql: Sql, id: string, token: string) => Promise<boolean>) => {
		if (db.dialect === 'sqlite' || handle.nextToken) return false
		try {
			return await db.autocommit(sql => atOnce(sql, handle.id, handle.token))
		} catch (error) {
			expectLate(db, handle, error)
			throw error
		}
	}

	/** Saves the credentials, and the device of whatsmeow once there is one. */
	const saveAccount = async (
		sql: Sql,
		id: string,
		storedNextId: number,
		{ text, nextPreKeyId, device }: SavedCreds,
		owner?: string,
		existingDevice?: { row: SqlRow; jid: string | null }
	) => {
		const unchangedDevice =
			!!device &&
			!!existingDevice &&
			existingDevice.jid === device.jid &&
			deviceMatches(existingDevice.row, device.values)
		if (device && !unchangedDevice) await saveDevice(sql, device, id)

		if (owner !== undefined) {
			await sql.run('UPDATE baileys_sql_accounts SET jid = ?, creds = ?, next_pre_key_id = ?, owner = ? WHERE id = ?', [
				device?.jid ?? null,
				text,
				Math.max(storedNextId, nextPreKeyId),
				owner,
				id
			])
		} else {
			await sql.run('UPDATE baileys_sql_accounts SET jid = ?, creds = ?, next_pre_key_id = ? WHERE id = ?', [
				device?.jid ?? null,
				text,
				Math.max(storedNextId, nextPreKeyId),
				id
			])
		}
	}

	const takeCreds = (handle: Handle) => {
		handle.hasIncompleteCreds = true
		handle.latestCreds = snapshotCreds(handle.creds)
		handle.hasIncompleteCreds = false
	}

	/** What a closed handle was asked to save and could not. Throws if that was incomplete, unless it is complete by now. */
	const credsToSave = (handle: Handle) => {
		if (handle.hasIncompleteCreds) takeCreds(handle)
		return handle.latestCreds === handle.savedCreds ? undefined : handle.latestCreds
	}

	/** Reads an account. With a token, it is taken over from whoever had it, and made ready for Baileys. */
	const load = async (sql: Sql, id: string, token: string | undefined) => {
		let { row, device, reads } = await readAccount(sql, id, !!token)
		if (!row && !device && id.includes('@')) {
			throw new Error('There is no such device in the database. To pair a new one, choose an ID without `@`.')
		}

		if (!row && !device && !token) throw new Error('There is no such account in the database, so it cannot be read')

		if (!row) {
			const creds = device ? credsFromDevice(device, undefined) : initAuthCreds()
			row = { id, jid: device ? id : null, owner: RELEASED, next_pre_key_id: 1, creds: encodeCreds(creds) }
			if (token) {
				await sql.insert(
					'baileys_sql_accounts',
					['id', 'jid', 'owner', 'next_pre_key_id', 'creds'],
					[[row.id, row.jid, row.owner, row.next_pre_key_id, row.creds]],
					'ON CONFLICT DO NOTHING'
				)
				// another process can have been faster, and have saved a device too
				const reloaded = await readAccount(sql, id, true)
				row = reloaded.row!
				device = reloaded.device
				reads = reloaded.reads
			}
		}

		const before = token ? open.get(row.id) : undefined
		const isOwner = !!before && [before.token, before.nextToken].includes(row.owner)
		const hasAccount = isOwner && before.token !== RELEASED && !before.claim.error
		const live = hasAccount && !before.closed ? before : undefined
		const isLive = !!live
		// Closing it is not done, or has failed. What it had to save is saved here, together with the new owner, so that
		// this waits for nobody and the old handle has nothing left to save.
		const unsaved = hasAccount && before.closed ? credsToSave(before) : undefined
		if (unsaved) {
			await saveAccount(sql, row.id, row.next_pre_key_id, unsaved)
			const reloaded = await readAccount(sql, row.id, true)
			row = reloaded.row!
			device = reloaded.device
			reads = reloaded.reads
		}

		const creds = isLive ? live.creds : device ? credsFromDevice(device, row.creds) : decodeCreds(row.creds)
		const jid = isPaired(creds) && (isLive || device) ? creds.me!.id : undefined
		let layout: LidLayout = { sessions: new Map(), senderKeys: new Set() }
		let latestCreds: SavedCreds | undefined
		const existingDevice = device ? { row: device, jid: row.jid } : undefined

		// what is open can have another device by now, or save rows that were not there yet
		if (isLive) reads = undefined
		if (jid && reads) {
			applyCatchUp(creds, row.next_pre_key_id, reads.highestId, reads.keyIds, reads.hasVersion)
		} else if (jid && !isLive) {
			await catchUp(sql, creds, jid, row.next_pre_key_id)
		}

		// keys can have been saved, and even used up, before the credentials say so
		if (isLive && row.next_pre_key_id > creds.nextPreKeyId) {
			creds.nextPreKeyId = creds.firstUnuploadedPreKeyId = row.next_pre_key_id
		}

		let savedCreds: SavedCreds | undefined
		if (token) {
			latestCreds = live?.latestCreds
			savedCreds = snapshotCreds(creds)
			await saveAccount(sql, row.id, row.next_pre_key_id, savedCreds, token, existingDevice)
			if (jid) {
				const own = { jid, lid: creds.me!.lid }
				const canKeep = reads
					? row.owner === RELEASED && reads.onlyOurs && (!own.lid || !reads.movedOwnSenderKey)
					: await canKeepOwnSenderKeys(sql, row.owner, own)
				if (!canKeep) await forgetOwnSenderKeys(sql, own)
				layout = await moveAllToLid(sql, { jid, address: addressOf(jid) }, logger, reads?.found)
				// A fork looks for sessions to turn into post-quantum ones only until this says that it is done.
				if (hasKyberState) await sql.run('UPDATE whatsmeow_kyber_state SET migrated = ? WHERE jid = ?', [false, jid])
			}
		}

		const owner = jid ? ownerOf(jid, creds, layout) : undefined
		/** What the app wanted to save with the live handle after this has read the credentials that both share. */
		const savedSince = (): Pick<Handle, 'latestCreds' | 'hasIncompleteCreds'> | undefined =>
			live && {
				latestCreds: live.latestCreds === latestCreds ? undefined : live.latestCreds,
				hasIncompleteCreds: live.hasIncompleteCreds
			}
		return { account: { id: row.id, order: ++order, creds, jid, owner, layout }, savedSince, savedCreds }
	}

	/** All accounts that are open here learn what one of them saved. */
	const tellLids = (lids: SignalDataSet['lid-mapping']) => {
		for (const [pn, lid] of Object.entries(lids ?? {})) {
			if (!lid || pn.endsWith('_reverse')) continue
			for (const { layout, closed } of open.values()) if (!closed) layout.onLid?.(pn, lid)
		}
	}

	/** Ends what is open of an account whose row was changed by the store itself. */
	const replaceWith = (change: { id: string; order: number }, reason: string) => {
		const handle = open.get(change.id)
		if (isLatest(change) && handle) refuse(handle, replacedError(reason))
	}

	const keysOf = (handle: Handle, claim?: Claim): SignalKeyStore => {
		/** Throws unless this socket may use the account. */
		const assertUsable = () => {
			assertStoreOpen()
			if (handle.closed) throw handle.closed
			const error = claim?.error ?? handle.claim.error
			if (error) throw error
		}

		const reset = async (sql: Sql) => {
			if (claim?.mustReset && handle.owner) await forgetOwnSenderKeys(sql, handle.owner)
		}

		// Some records are in several tables, and someone else can change them meanwhile: the owner if this only reads, or
		// whoever takes the account over. Then only a version with the hashes of another one would be wrong. It is seldom
		// read, while a snapshot for each message would cost two more round trips.
		const needsSnapshot = (type?: SignalDataType) => handle.isReadOnly || type === 'app-state-sync-version'

		const read = <T>(work: (sql: Sql, owner: KeyOwner) => Promise<T>, none: T, type?: SignalDataType): Promise<T> => {
			assertUsable()
			return handle.inOrder(async () => {
				const { owner } = handle
				if (!owner) return none
				if (claim?.mustReset) {
					await change(handle, reset)
					claim.mustReset = false
				}

				if (!needsSnapshot(type)) return db.autocommit(sql => work(sql, owner))
				return db.snapshot(async sql => {
					// nobody tells a reader that the account was taken over, so it has to look
					if (handle.isReadOnly && !(await hasDevice(sql, owner.jid, handle.identity))) {
						const error = replacedError('The device of this account was linked again, or deleted')
						refuse(handle, error)
						throw error
					}

					return work(sql, owner)
				})
			})
		}

		/** With `lids`, all accounts that are open here learn what was saved. */
		const write = async (work: (owner: KeyOwner) => Save | undefined, lids?: SignalDataSet['lid-mapping']) => {
			assertUsable()
			if (handle.isReadOnly) throw readOnlyError()
			// or a socket behind a wrapper without `claim` could go on next to the one that has the account
			if (!claim && handle.claim.onReplaced) {
				throw replacedError('A socket has this account. To change its keys, use `sock.authState.keys`')
			}

			const { creds } = handle
			if (!isPaired(creds)) throw new Error('Keys can only be saved after the account was paired')
			const jid = creds.me!.id
			const owner = handle.owner?.jid === jid ? handle.owner : ownerOf(jid, creds, handle.layout)
			owner.lid = creds.me!.lid
			let save: ReturnType<typeof work>
			// The credentials may not have been saved since pairing, and every key belongs to a saved device.
			let account: SavedCreds | undefined
			try {
				save = work(owner)
				if (save && handle.jid !== jid) handle.latestCreds = account = snapshotCreds(creds)
			} catch (error) {
				handle.hasLostChanges = true
				throw error
			}

			if (!save) return
			if (typeof save !== 'function' && !account && !claim?.mustReset) {
				try {
					await handle.saveInOrder(handle, save)
				} catch (error) {
					noteReplaced(handle, error)
					throw handle.claim.error && isReplaced(error) ? handle.claim.error : error
				}
			} else {
				await handle.inOrder(async () => {
					let savesCreds = false
					try {
						if (typeof save === 'function' && save.atOnce && !account && !claim?.mustReset) {
							if (await saveAtOnce(handle, save.atOnce)) return
						}

						const isNewDevice = !!account
						await change(
							handle,
							async (sql, row) => {
								savesCreds = !!account && row.jid !== jid
								if (account && savesCreds) await saveAccount(sql, row.id, row.next_pre_key_id, account)
								await reset(sql)
								await saveWith(sql, save)
							},
							{ isDurable: isNewDevice }
						)
					} catch (error) {
						handle.hasLostChanges = true
						throw error
					}

					if (claim) claim.mustReset = false
					if (savesCreds) handle.savedCreds = account
					handle.jid = jid
					handle.owner = owner
				})
			}

			tellLids(lids)
		}

		async function* pages(type: SignalDataType) {
			let after: SqlValue[] | undefined
			do {
				const position = after
				const page = await read((sql, owner) => listKeyIds(sql, owner, type, position), { ids: [] })
				if (page.ids.length) yield page.ids
				after = page.next
			} while (after)
		}

		const get = async <T extends SignalDataType>(type: T, ids: string[]) => {
			let found: Map<string, unknown>
			// nothing has to be waited for in SQLite, so it would only cost time there to find out what goes together
			if (db.dialect === 'sqlite' || claim?.mustReset || needsSnapshot(type)) {
				found = await read(
					(sql, owner) => readKeys(sql, owner, type, ids),
					new Map<string, SignalDataTypeMap[T]>(),
					type
				)
			} else {
				assertUsable()
				found = await handle.readInOrder(handle, type, ids)
			}

			// unlike an assignment, this also works for the ID `__proto__`
			return Object.fromEntries(found) as Record<string, SignalDataTypeMap[T]>
		}

		return {
			lidLayout: handle.layout,
			get,
			set: (data: SignalDataSet) => write(owner => encodeKeys(owner, data), data['lid-mapping']),
			clear: async () => {
				assertUsable()
				// before pairing there are none
				if (isPaired(handle.creds))
					await write(
						({ jid }) =>
							sql =>
								clearKeys(sql, jid)
					)
			},
			list: async function* <T extends SignalDataType>(type: T) {
				for await (const ids of pages(type)) {
					for (const [id, value] of Object.entries(await get(type, ids))) yield [id, value] as const
				}
			},
			listIds: async function* (type: SignalDataType) {
				for await (const ids of pages(type)) yield* ids
			},
			claim: onReplaced => {
				const before = handle.claim
				const error = handle.closed ?? before.error ?? (isStoreClosed ? storeClosedError() : undefined)
				if (error) {
					// the socket is still being made, so it can't close yet
					queueMicrotask(() => onReplaced(error))
					// nor may it answer for the socket that had the account
					return {
						...keysOf(handle, { error, mustReset: false }),
						lidLayout: { sessions: new Map(), senderKeys: new Set() }
					}
				}

				// one that only reads has no group keys of its own to forget
				const mustReset = !handle.isReadOnly && (!!before.onReplaced || before.mustReset)
				const next: Claim = { onReplaced, mustReset }
				// first, as the listener of the other one may claim it again
				handle.claim = next
				if (before.onReplaced) endClaim(before, replacedError('Another socket was opened with this auth state'))
				return keysOf(handle, next)
			}
		}
	}

	const saveCreds = async (handle: Handle): Promise<void> => {
		const closed = handle.closed ?? (isStoreClosed ? storeClosedError() : undefined)
		if (closed) {
			if (!handle.claim.onReplaced) throw closed
			// a socket that was not closed first goes on with its events, and nobody handles an error there
			logger.warn(
				'the credentials changed after their auth state was closed, so they are not saved. Close the socket first'
			)
			return
		}

		if (handle.isReadOnly) throw readOnlyError()
		// before anything else can change them
		if (!handle.claim.error) takeCreds(handle)
		const saving = trySaveCreds(handle, 0)
		handle.credsSaves.add(saving)
		try {
			await saving
		} finally {
			handle.credsSaves.delete(saving)
		}
	}

	const saveCredsOnce = async (handle: Handle, account: SavedCreds, isLong?: boolean) => {
		const jid = account.device?.jid
		// the phone links it only once, so a power cut must not lose it
		const isNewDevice = !!jid && jid !== handle.jid
		const fast = !isNewDevice && !isLong && !handle.nextToken && sameDevice(handle.savedCreds, account)
		try {
			const updated =
				fast &&
				(await db.autocommit(async sql => {
					const fn = sql.dialect === 'postgres' ? 'GREATEST' : 'MAX'
					const q = `UPDATE baileys_sql_accounts SET jid = ?, creds = ?, next_pre_key_id = ${fn}(next_pre_key_id, ?) WHERE id = ? AND owner = ?`
					const p: SqlValue[] = [jid ?? null, account.text, account.nextPreKeyId, handle.id, handle.token]
					return sql.runChanges
						? (await sql.runChanges(q, p)) === 1
						: (await sql.all(`${q} RETURNING 1`, p)).length === 1
				}))
			if (!updated) {
				await change(handle, (sql, row) => saveAccount(sql, row.id, row.next_pre_key_id, account), {
					isDurable: isNewDevice,
					isLong
				})
			}
		} catch (error) {
			// A fast update whose answer was lost may still run late on Postgres; rotating the owner blocks it,
			// and clearing savedCreds ensures the next attempt does not skip the full transactional path.
			if (fast) expectLate(db, handle, error)
			handle.savedCreds = undefined
			throw error
		}

		if (jid !== handle.jid) handle.owner = jid ? ownerOf(jid, handle.creds, handle.layout) : undefined
		handle.jid = jid
		handle.savedCreds = account
	}

	const trySaveCreds = async (handle: Handle, attempt: number): Promise<void> => {
		try {
			if (handle.claim.error) throw handle.claim.error
			const account = handle.latestCreds!
			await handle.inOrder(() => saveCredsOnce(handle, account))
		} catch (error) {
			// Apps pass this function to an event and handle no errors there, so a rejection would end the process. The
			// socket has the error already, and closes with it.
			if (error === handle.claim.error && handle.claim.onReplaced) return
			const pause = RETRIES_MS[attempt]
			if (pause === undefined || !db.isTemporary?.(error)) throw error
			logger.warn({ err: describeError(error) }, 'could not save the credentials, trying again')
			await delay(pause)
			return trySaveCreds(handle, attempt + 1)
		}
	}

	/**
	 * Waits for everything that was started, and leaves the account ready for whatsmeow. That one looks under the LID and
	 * moves older rows only when a message comes from the phone number, so what Baileys didn't use since it learned a LID
	 * would be lost for it. Our own group keys only stay if it is saved who has them and nobody has to lose one. Then it
	 * releases the account, so that the next one who opens it can rely on what is saved.
	 */
	const leave = (handle: Handle) =>
		handle.inOrder(async () => {
			const { layout, isReadOnly, claim } = handle
			if (isReadOnly || claim.error) return
			const unsaved = credsToSave(handle)
			if (unsaved) {
				try {
					// The app has heard of the error, but whoever opens the account next would go on with older credentials.
					await saveCredsOnce(handle, unsaved, true)
				} catch (error) {
					if (error === claim.error) return
					throw error
				}
			}

			const { owner } = handle
			if (!owner) return
			const mustMove = layout.sessions.size > 0 || layout.senderKeys.size > 0
			const mustForget = !!handle.hasLostChanges || claim.mustReset || !!layout.hasUnsavedGroupChanges?.()
			// this can run once more, when the whole store closes
			if (!mustMove && !mustForget && handle.token === RELEASED) return
			try {
				let remaining: LidLayout | undefined
				await change(
					handle,
					async (sql, row) => {
						if (mustMove) remaining = await moveAllToLid(sql, owner, logger)
						if (mustForget) await forgetOwnSenderKeys(sql, owner)
						await sql.run('UPDATE baileys_sql_accounts SET owner = ? WHERE id = ?', [RELEASED, row.id])
					},
					{ isLong: true }
				)
				handle.token = RELEASED
				handle.hasLostChanges = claim.mustReset = false
				if (!remaining) return
				layout.sessions.clear()
				layout.senderKeys.clear()
				// if the whole store is closing, another account can still bring the LIDs of these
				for (const [pn, devices] of remaining.sessions) layout.sessions.set(pn, devices)
				for (const sender of remaining.senderKeys) layout.senderKeys.add(sender)
			} catch (error) {
				// whoever has the account now did this when they opened it
				if (error === handle.claim.error) return
				if (mustMove || mustForget) throw error
				// only costs new group keys the next time
				logger.warn({ err: describeError(error) }, 'could not mark an account as closed')
			}
		})

	/** Leaves an account, and notes why if that fails. Another try can work then, unless the database is lost. */
	const finish = async (handle: Handle) => {
		handle.failure = undefined
		try {
			await leave(handle)
		} catch (error) {
			const lost = db.lost?.()
			if (lost) forget(handle)
			handle.failure = lost ?? error
			throw handle.failure
		}
	}

	/** Lets the store close only after a call is done. */
	const track = async <T>(call: Promise<T>): Promise<T> => {
		calls.add(call)
		try {
			return await call
		} finally {
			calls.delete(call)
		}
	}

	/** Waits for everything that any account has started to save. */
	const allInOrder = () => Promise.all([...handles].map(handle => handle.inOrder(async () => {})))

	const closeAll = async () => {
		// Whoever takes over an account has to hear of it, so what has begun is finished.
		await Promise.allSettled(calls)
		// Any account can still be saving a LID that all others need.
		await Promise.allSettled([...handles].flatMap(({ credsSaves }) => [...credsSaves]))
		await allInOrder()
		const left = await Promise.allSettled(
			[...handles].map(async handle => {
				await finish(handle)
				forget(handle)
			})
		)
		// only these handles still know what was not saved, so the database stays open for another try
		for (const result of left) if (result.status === 'rejected') throw result.reason
		await db.close()
	}

	/** Whether an account was taken over with this token, although the answer to that got lost. */
	const hasTaken = async (id: string, token: string, attempt = 0): Promise<boolean> => {
		try {
			// with the lock, this reads the row after any open transaction
			const [row] = await db.autocommit(sql =>
				sql.all(`SELECT owner FROM baileys_sql_accounts WHERE id = ?${forUpdate(sql)}`, [id])
			)
			return row?.owner === token
		} catch (error) {
			const pause = RETRIES_MS[attempt]
			if (pause === undefined || !db.isTemporary?.(error)) return false
			await delay(pause)
			return hasTaken(id, token, attempt + 1)
		}
	}

	const store: AuthStore = {
		account: async (id, { readOnly = false } = {}): Promise<AuthStoreState> => {
			assertAccountId(id)
			assertStoreOpen()
			return track(
				opening.withLock({ namespace: 'account', id }, async () => {
					const token = readOnly ? undefined : randomUUID()
					// the credentials of a device that was just linked can still have to be saved, and this does it
					const current = open.get(id)
					// incomplete ones are taken again from what the app has by now, see `credsToSave`
					const newJid =
						current?.closed && !current.hasIncompleteCreds
							? current.latestCreds?.device?.jid
							: current && isPaired(current.creds) && current.creds.me!.id
					const isDurable = !!newJid && newJid !== current!.jid
					let loaded: Awaited<ReturnType<typeof load>> | undefined
					const work = async (sql: Sql) => {
						const result = await load(sql, id, token)
						// takes nothing from anyone if the store was closed meanwhile
						assertStoreOpen()
						loaded = result
					}

					let isCommitted = false
					try {
						await (readOnly ? db.snapshot(work, { isLong: true }) : db.transaction(work, { isDurable, isLong: true }))
						isCommitted = true
					} catch (error) {
						// If it was saved, the socket that had the account has lost it, and only this knows that nobody else took it.
						// Loading it once more would not do, as the row has our token by now.
						const isTaken = !!token && !!loaded && db.isUnclear?.(error) && (await hasTaken(loaded.account.id, token))
						if (!isTaken) throw error
						logger.warn({ err: describeError(error) }, 'opened an account, although the database did not say so')
					}

					const { account, savedSince, savedCreds } = loaded!
					const handle: Handle = {
						...account,
						savedCreds: isCommitted ? savedCreds : undefined,
						// the old handle can't save it any more, so this one does when it closes
						...savedSince(),
						...(sqliteQueue ?? makeQueue(db)),
						token: token ?? '',
						isReadOnly: readOnly,
						identity: Buffer.from(account.creds.signedIdentityKey.private),
						credsSaves: new Set(),
						claim: { mustReset: false }
					}
					handles.add(handle)
					if (!readOnly) {
						const before = open.get(handle.id)
						if (!isLatest(handle)) {
							refuse(handle, replacedError('This account was opened again, or deleted'))
						} else {
							if (before) refuse(before, replacedError('This account was opened again'))
							open.set(handle.id, handle)
						}
					}

					return {
						state: { creds: handle.creds, keys: keysOf(handle) },
						saveCreds: () => saveCreds(handle),
						close: async () => {
							// it stays in `open` until all is saved, for whoever opens the account before
							handle.closed ??= new Error('This auth state is closed')
							// closed already
							if (!handles.has(handle)) return
							if (!closing) {
								await Promise.allSettled(handle.credsSaves)
								// another account can be saving a LID that this one needs
								await allInOrder()
								await finish(handle)
							}

							// the store does it again, after what all accounts were still saving
							if (!closing) return forget(handle)
							await closing.catch(() => {
								// it can be the error of another account
								if (handle.failure) throw handle.failure
							})
						}
					}
				})
			)
		},
		importAccount: async (id, { creds, keys }) => {
			assertAccountId(id)
			assertStoreOpen()
			const account = snapshotCreds(creds)
			const { device } = account
			if (!device) throw new Error('This account is not paired yet, so there is nothing to copy')
			// `account()` takes a JID for the device that has it
			if (id.includes('@') && id !== device.jid) {
				throw new Error('The account ID looks like the JID of another device. Use a name, or the JID of this device')
			}

			const all = await readAll(keys)
			assertStoreOpen()
			const copy = async (sql: Sql) => {
				const row = await findRow(sql, id)
				// nothing here may be replaced, unlike when the phone links a device anew
				if (row?.jid || (await readDevice(sql, id)) || (await readDevice(sql, device.jid))) throw takenError()
				if (!row) {
					await sql.insert(
						'baileys_sql_accounts',
						['id', 'jid', 'owner', 'next_pre_key_id', 'creds'],
						[[id, null, RELEASED, 1, account.text]],
						''
					)
				}

				await addDevice(sql, device)
				await saveAccount(sql, id, row?.next_pre_key_id ?? 1, account)
				const { data, lids, conflicts } = await importLids(sql, all)
				const owner = ownerOf(device.jid, creds, { sessions: new Map(), senderKeys: new Set() })
				const save = encodeKeys(owner, data)
				if (save) await saveWith(sql, save)
				// nobody knows whether a member left since the last message
				await forgetOwnSenderKeys(sql, owner)
				await moveAllToLid(sql, owner, logger)
				// someone can still be waiting for a phone to link this ID
				await sql.run('UPDATE baileys_sql_accounts SET owner = ? WHERE id = ?', [RELEASED, id])
				return { id, order: ++order, lids, conflicts }
			}

			// the old files may be deleted next
			const importing = db.transaction(copy, { isDurable: true, isLong: true })
			const imported = await track(importing).catch(error => {
				// Postgres noticed that another process was faster
				throw (error as { code?: string }).code === '23505' ? takenError() : error
			})
			replaceWith(imported, 'This account was copied from another auth state')
			tellLids(imported.lids)
			if (imported.conflicts) {
				logger.warn(
					{ contacts: imported.conflicts },
					'some contacts have another LID in this store, so their sessions were not copied and are made anew'
				)
			}
		},
		listAccounts: async () => {
			assertStoreOpen()
			const rows = await track(
				db.autocommit(sql =>
					sql.all(
						'SELECT COALESCE(a.id, d.jid) AS id, d.jid AS jid FROM whatsmeow_device d LEFT JOIN baileys_sql_accounts a ON a.jid = d.jid ' +
							'UNION ALL SELECT id, NULL FROM baileys_sql_accounts WHERE jid IS NULL ORDER BY id'
					)
				)
			)
			return (rows as { id: string; jid?: string | null }[]).map(({ id, jid }) => (jid ? { id, jid } : { id }))
		},
		deleteAccount: async id => {
			assertAccountId(id)
			// If an account can never be saved, closing the store fails until it is deleted. So this still works then.
			while (closing) {
				const isClosed = await closing.then(
					() => true,
					() => false
				)
				if (isClosed) throw storeClosedError()
			}

			const deleted = await track(
				db.transaction(
					async sql => {
						const row = await findRow(sql, id)
						const jid = row?.jid ?? ((await readDevice(sql, id)) ? id : undefined)
						if (jid) await deleteDevice(sql, jid)
						if (row) await sql.run('DELETE FROM baileys_sql_accounts WHERE id = ?', [row.id])
						return row || jid ? { id: row?.id ?? id, order: ++order } : undefined
					},
					{ isLong: true }
				)
			)
			if (deleted) replaceWith(deleted, 'This account was deleted from the database')
			return deleted !== undefined
		},
		close: async () => {
			isStoreClosed = true
			closing ??= closeAll().catch(error => {
				// there is nothing left to close if the database is lost
				closing = db.lost?.() ? Promise.resolve() : undefined
				throw error
			})
			await closing
		}
	}
	return store
}
