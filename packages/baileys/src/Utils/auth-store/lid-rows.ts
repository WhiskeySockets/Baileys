import { findOtherIdentities, listDevice, mergeSenderKeys, sessionIdentityOf } from '../../Signal/lid-layout'
import type { LidLayout } from '../../Types'
import { jidDecode, WADeviceId } from '../../WABinary'
import type { ILogger } from '../logger'
import type { Sql, SqlRow } from './database'
import { senderKeyFromGo, senderKeyToGo, sessionFromGo } from './records'

/** The device whose rows a statement may touch. */
export type OwnDevice = {
	/** Its JID, which is in every row. */
	jid: string
	/** Its phone number address, as whatsmeow writes it: `user:device`. */
	address: string
}

type Table = { name: string; column: string; others: string[] }

const SESSIONS: Table = { name: 'whatsmeow_sessions', column: 'their_id', others: ['session'] }
const IDENTITIES: Table = { name: 'whatsmeow_identity_keys', column: 'their_id', others: ['identity'] }
const SENDER_KEYS: Table = { name: 'whatsmeow_sender_keys', column: 'sender_id', others: ['chat_id', 'sender_key'] }

/** The phone number of an address, whether Meta hosts the device, and the rest with the device in it. */
const PN_ADDRESS = /^(\d+)(_128)?(:(\d+).*)$/s

/** Notes that a device has a session, an identity key or a sender key, unless the address has a LID. */
export const notePhoneNumber = (layout: LidLayout, type: keyof LidLayout, address: string) => {
	const [, pn, , , device] = PN_ADDRESS.exec(address) ?? []
	if (pn && device) listDevice(layout, type, pn, device)
}

const FIND_ALL_ADDRESSES_SQL =
	"SELECT 0 AS src, their_id AS address FROM whatsmeow_sessions WHERE our_jid = ? AND their_id <> ? AND replace(their_id, '_1:', '') = their_id " +
	"UNION ALL SELECT 1 AS src, their_id AS address FROM whatsmeow_identity_keys WHERE our_jid = ? AND their_id <> ? AND replace(their_id, '_1:', '') = their_id " +
	"UNION ALL SELECT 2 AS src, sender_id AS address FROM (SELECT DISTINCT sender_id FROM whatsmeow_sender_keys WHERE our_jid = ? AND sender_id <> ? AND replace(sender_id, '_1:', '') = sender_id) s"

/** Records a phone-number address in `map`, grouped by phone number. */
export const addPhoneAddress = (map: Map<string, string[]>, address: string) => {
	const pn = PN_ADDRESS.exec(address)?.[1]
	if (!pn) return
	const list = map.get(pn)
	if (list) list.push(address)
	else map.set(pn, [address])
}

/** The addresses with a phone number across sessions, identities and sender keys, by phone number. */
const findAllAddresses = async (sql: Sql, device: OwnDevice) => {
	const found: [Map<string, string[]>, Map<string, string[]>, Map<string, string[]>] = [new Map(), new Map(), new Map()]
	if (sql.dialect === 'sqlite') {
		for (const [i, { name, column }] of [SESSIONS, IDENTITIES, SENDER_KEYS].entries()) {
			const distinct = i === 2 ? 'DISTINCT ' : ''
			const rows = await sql.all(
				`SELECT ${distinct}${column} AS address FROM ${name} WHERE our_jid = ? AND ${column} <> ? AND replace(${column}, '_1:', '') = ${column}`,
				[device.jid, device.address]
			)
			for (const { address } of rows as { address: string }[]) addPhoneAddress(found[i]!, address)
		}

		return found
	}

	// our own keys for a group stay where Baileys looks for them
	const rows = await sql.all(FIND_ALL_ADDRESSES_SQL, [
		device.jid,
		device.address,
		device.jid,
		device.address,
		device.jid,
		device.address
	])
	for (const row of rows as { src: number | string; address: string }[]) {
		addPhoneAddress(found[Number(row.src)]!, row.address)
	}

	return found
}

const readLids = async (sql: Sql, pns: string[]) => {
	const { condition, param } = sql.among('pn', pns)
	// nobody may give a number another LID before its rows have moved
	const lock = sql.dialect === 'postgres' ? ' ORDER BY lid FOR SHARE' : ''
	const rows = await sql.all(`SELECT lid, pn FROM whatsmeow_lid_map WHERE ${condition}${lock}`, [param])
	return new Map((rows as { lid: string; pn: string }[]).map(({ lid, pn }) => [pn, lid]))
}

/** Two rows of one member as one, as each can have keys that are still needed. */
const mergeRows = (byLid: SqlRow, byPn: SqlRow, logger: ILogger) => {
	const [lidKey, pnKey] = [byLid, byPn].map(row => {
		try {
			return senderKeyFromGo(row.sender_key as Uint8Array)
		} catch {
			return undefined
		}
	})
	if (lidKey && pnKey) return senderKeyToGo(mergeSenderKeys(lidKey, pnKey))
	logger.warn(
		{ server: jidDecode(String(byLid.chat_id))?.server },
		'could not read one of two sender keys of a member, keeping the other one'
	)
	return pnKey ? byPn.sender_key : byLid.sender_key
}

/** How many addresses are moved at once, as their rows are in memory meanwhile. */
const MOVES = 500

/** The address under the LID for each address with a phone number. Of two for the same one, the first counts. */
const targetsOf = (found: Map<string, string[]>, lids: Map<string, string>, isSenderKeys = false) => {
	const targets = new Map<string, string>()
	for (const [pn, lid] of lids) {
		// device 99 can have a row as a hosted device and one without that
		const isHosted = (address: string) => Number(address.startsWith(`${pn}_128:`))
		for (const address of [...(found.get(pn) ?? [])].sort((a, b) => isHosted(b) - isHosted(a))) {
			targets.set(
				address,
				address.replace(PN_ADDRESS, (_, _pn, hosted, rest, device) => {
					// Baileys looks for the session of device 99 only as that of a hosted device
					const kind = hosted || (Number(device) === WADeviceId.COEXISTENCE && !isSenderKeys) ? '_129' : '_1'
					return `${lid}${kind}${rest}`
				})
			)
		}
	}

	return targets
}

/** The address of the session for status messages. It has the same identity as the one for chats. */
const statusOf = (address: string) => `${address}_status`

/** The addresses of devices that have a session or an identity key. The session for status messages counts as theirs. */
const joinDevices = (...found: Map<string, string[]>[]) => {
	const joined = new Map<string, string[]>()
	for (const [pn, addresses] of found.flatMap(map => [...map])) {
		const devices = addresses.map(address => address.replace(/_status$/, ''))
		joined.set(pn, [...new Set([...(joined.get(pn) ?? []), ...devices])])
	}

	return joined
}

const readSession = (row: Uint8Array) => {
	try {
		return sessionFromGo(row)
	} catch {
		return undefined
	}
}

/**
 * Deletes what belongs to another identity than the one that a device goes on with, so that the rest can move. A session
 * that can't be read must not take the place of a good one either, as whatsmeow would never replace it.
 */
const dropOtherIdentities = async (sql: Sql, device: OwnDevice, targets: Map<string, string>) => {
	const aliases = new Map<string, string[]>()
	for (const [address, target] of targets) aliases.set(target, [...(aliases.get(target) ?? []), address])
	const all = [...aliases].map(([target, addresses]) => [target, ...addresses])
	for (let start = 0; start < all.length; start += MOVES) {
		const devices = all.slice(start, start + MOVES)
		const select = async <T>({ name }: Table, column: string, addresses: string[]) => {
			const { condition, param } = sql.among('their_id', addresses)
			const rows = await sql.all(
				`SELECT their_id, ${column} AS value FROM ${name} WHERE our_jid = ? AND ${condition}`,
				[device.jid, param]
			)
			return new Map(rows.map(row => [row.their_id as string, row.value as T]))
		}

		const withStatus = (addresses: string[]) => addresses.flatMap(address => [address, statusOf(address)])
		const identities = await select<Uint8Array>(IDENTITIES, 'identity', devices.flat())
		// the keys in sessions are large, and mostly only whether there is one counts
		const sessions = await select(SESSIONS, '1', withStatus(devices.flat()))
		const hasSession = (address: string) => sessions.has(address) || sessions.has(statusOf(address))
		// almost no device has more than one address
		const several = devices.filter(
			addresses => addresses.filter(address => identities.has(address) || hasSession(address)).length > 1
		)
		if (!several.length) continue
		const dropped: string[] = []
		const records = await select<Uint8Array>(SESSIONS, 'session', withStatus(several.flat()))
		for (const addresses of several) {
			for (const ids of [addresses, addresses.map(statusOf)]) {
				const damaged = ids.filter(id => records.has(id) && !readSession(records.get(id)!))
				if (!ids.some(id => records.has(id) && !damaged.includes(id))) continue
				for (const id of damaged) sessions.delete(id)
				dropped.push(...damaged)
			}

			for (const address of addresses) {
				if (identities.has(address)) continue
				// sessions of older versions have no saved identity
				const [identity] = [address, statusOf(address)].flatMap(id => {
					const row = records.get(id)
					return (row && sessionIdentityOf(readSession(row))) ?? []
				})
				if (identity) identities.set(address, identity)
			}
		}

		const others = several.flatMap(addresses =>
			findOtherIdentities(
				addresses.map(address => ({
					address,
					identity: identities.get(address),
					chat: Number(sessions.has(address)),
					status: Number(sessions.has(statusOf(address)))
				}))
			)
		)
		dropped.push(...withStatus(others))
		for (const [{ name }, addresses] of [
			[SESSIONS, dropped],
			[IDENTITIES, others]
		] as const) {
			if (!addresses.length) continue
			const { condition, param } = sql.among('their_id', addresses)
			await sql.run(`DELETE FROM ${name} WHERE our_jid = ? AND ${condition}`, [device.jid, param])
		}
	}
}

/**
 * Moves the rows of some addresses to the LID. Other accounts can save LIDs at any time, so the ones to use are read
 * once, by the caller: only what was copied may be deleted.
 */
const moveRows = async (
	sql: Sql,
	device: OwnDevice,
	{ name, column, others }: Table,
	targets: Map<string, string>,
	logger: ILogger
) => {
	const all = [...targets.keys()]
	for (let start = 0; start < all.length; start += MOVES) {
		const some = all.slice(start, start + MOVES)
		const select = (addresses: string[]) => {
			const { condition, param } = sql.among(column, addresses)
			return sql.all(`SELECT ${[column, ...others].join(', ')} FROM ${name} WHERE our_jid = ? AND ${condition}`, [
				device.jid,
				param
			])
		}

		const order = new Map(some.map((address, i) => [address, i]))
		const rows = (await select(some))
			.sort((a, b) => order.get(a[column] as string)! - order.get(b[column] as string)!)
			.map(row => ({ ...row, [column]: targets.get(row[column] as string)! }))
		if (name === SENDER_KEYS.name) {
			const keyOf = (row: SqlRow) => `${String(row.chat_id)} ${String(row.sender_id)}`
			const kept = new Map((await select(some.map(address => targets.get(address)!))).map(row => [keyOf(row), row]))
			for (const row of rows) {
				const other = kept.get(keyOf(row))
				if (other) row.sender_key = mergeRows(other, row, logger)
			}
		}

		const columns = ['our_jid', column, ...others]
		await sql.insert(
			name,
			columns,
			rows.map(row => [device.jid, ...[column, ...others].map(other => row[other] as string | Uint8Array | null)]),
			// of two sessions the one under the LID wins
			name === SENDER_KEYS.name
				? 'ON CONFLICT (our_jid, chat_id, sender_id) DO UPDATE SET sender_key = excluded.sender_key'
				: 'ON CONFLICT DO NOTHING'
		)
		const { condition, param } = sql.among(column, some)
		await sql.run(`DELETE FROM ${name} WHERE our_jid = ? AND ${condition}`, [device.jid, param])
	}
}

/**
 * Moves everything that is still under a phone number although the LID is known. Go does it when it learns of the LID,
 * but only for the account that is connected. Baileys would do it too, but only for the devices it uses.
 *
 * @returns what remains under phone numbers
 */
export const moveAllToLid = async (
	sql: Sql,
	device: OwnDevice,
	logger: ILogger,
	prefetched?: [Map<string, string[]>, Map<string, string[]>, Map<string, string[]>]
): Promise<LidLayout> => {
	const remaining: LidLayout = { sessions: new Map(), senderKeys: new Set() }
	const tables = [SESSIONS, IDENTITIES, SENDER_KEYS]
	const found = prefetched ?? (await findAllAddresses(sql, device))
	const pns = [...new Set(found.flatMap(addresses => [...addresses.keys()]))]
	if (!pns.length) return remaining
	const lids = await readLids(sql, pns)
	const [sessions, identities] = found
	await dropOtherIdentities(sql, device, targetsOf(joinDevices(sessions, identities), lids))
	for (const [i, table] of tables.entries()) {
		await moveRows(sql, device, table, targetsOf(found[i]!, lids, table === SENDER_KEYS), logger)
		for (const [pn, addresses] of found[i]!) {
			if (lids.has(pn)) continue
			for (const address of addresses) {
				notePhoneNumber(remaining, table === SENDER_KEYS ? 'senderKeys' : 'sessions', address)
			}
		}
	}

	return remaining
}
