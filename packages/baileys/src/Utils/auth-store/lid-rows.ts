import { findOtherIdentities, listDevice, mergeSenderKeys } from '../../Signal/lid-layout'
import type { LidLayout } from '../../Types'
import type { ILogger } from '../logger'
import type { Sql, SqlRow } from './database'
import { senderKeyFromGo, senderKeyToGo } from './records'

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

/** The addresses with a phone number that a table has rows under, by phone number. */
const findAddresses = async (sql: Sql, device: OwnDevice, { name, column }: Table) => {
	// our own keys for a group stay where Baileys looks for them
	const rows = await sql.all(
		`SELECT DISTINCT ${column} AS address FROM ${name} WHERE our_jid = ? AND ${column} <> ? AND replace(${column}, '_1:', '') = ${column}`,
		[device.jid, device.address]
	)
	const found = new Map<string, string[]>()
	for (const { address } of rows as { address: string }[]) {
		const pn = PN_ADDRESS.exec(address)?.[1]
		if (pn) found.set(pn, [...(found.get(pn) ?? []), address])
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
	logger.warn({ group: byLid.chat_id }, 'could not read one of two sender keys of a member, keeping the other one')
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
					const kind = hosted || (device === '99' && !isSenderKeys) ? '_129' : '_1'
					return `${lid}${kind}${rest}`
				})
			)
		}
	}

	return targets
}

/** The address of the session for status messages. It has the same identity as the one for chats. */
const statusOf = (address: string) => `${address}_status`

/** Deletes what belongs to another identity than the one that a device goes on with, so that the rest can move. */
const dropOtherIdentities = async (sql: Sql, device: OwnDevice, targets: Map<string, string>) => {
	const aliases = new Map<string, string[]>()
	for (const [address, target] of targets) aliases.set(target, [...(aliases.get(target) ?? []), address])
	const all = [...aliases].map(([target, addresses]) => [target, ...addresses])
	for (let start = 0; start < all.length; start += MOVES) {
		const devices = all.slice(start, start + MOVES)
		const select = (table: Table, addresses: string[]) => {
			const { condition, param } = sql.among(table.column, addresses)
			// the keys in sessions are large, and only whether there is one counts
			const columns = table === IDENTITIES ? 'their_id, identity' : 'their_id'
			return sql.all(`SELECT ${columns} FROM ${table.name} WHERE our_jid = ? AND ${condition}`, [device.jid, param])
		}

		const identities = new Map(
			(await select(IDENTITIES, devices.flat())).map(row => [row.their_id as string, row.identity as Uint8Array])
		)
		const find = (sessions: Set<string>) =>
			devices.flatMap(addresses =>
				findOtherIdentities(
					addresses.map(address => ({
						address,
						identity: identities.get(address),
						chat: Number(sessions.has(address)),
						status: Number(sessions.has(statusOf(address)))
					}))
				)
			)
		// almost no device has two, and then the sessions don't matter
		if (!find(new Set()).length) continue
		const withStatus = (addresses: string[]) => addresses.flatMap(address => [address, statusOf(address)])
		const sessions = await select(SESSIONS, withStatus(devices.flat()))
		const dropped = withStatus(find(new Set(sessions.map(row => row.their_id as string))))
		const { condition, param } = sql.among('their_id', dropped)
		for (const { name } of [SESSIONS, IDENTITIES]) {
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
export const moveAllToLid = async (sql: Sql, device: OwnDevice, logger: ILogger): Promise<LidLayout> => {
	const remaining: LidLayout = { sessions: new Map(), senderKeys: new Set() }
	const tables = [SESSIONS, IDENTITIES, SENDER_KEYS]
	const found: Map<string, string[]>[] = []
	for (const table of tables) found.push(await findAddresses(sql, device, table))
	const pns = [...new Set(found.flatMap(addresses => [...addresses.keys()]))]
	const lids = pns.length ? await readLids(sql, pns) : new Map<string, string>()
	await dropOtherIdentities(sql, device, targetsOf(found[tables.indexOf(IDENTITIES)]!, lids))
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
