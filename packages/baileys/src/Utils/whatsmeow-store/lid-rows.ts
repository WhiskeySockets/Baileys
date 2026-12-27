import type { ILogger } from '../logger'
import type { Sql, SqlRow } from './database'
import { mergeSenderKeys } from './records'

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

/** The phone number in an address, or undefined for a LID. */
export const phoneNumberOf = (address: string) => PN_ADDRESS.exec(address)?.[1]

/** The addresses with a phone number that a table has rows under, by phone number. */
const findAddresses = async (sql: Sql, device: OwnDevice, { name, column }: Table) => {
	// our own keys for a group stay where Baileys looks for them
	const rows = await sql.all(
		`SELECT DISTINCT ${column} AS address FROM ${name} WHERE our_jid = ? AND ${column} <> ? AND replace(${column}, '_1:', '') = ${column}`,
		[device.jid, device.address]
	)
	const found = new Map<string, string[]>()
	for (const { address } of rows as { address: string }[]) {
		const pn = phoneNumberOf(address)
		if (pn) found.set(pn, [...(found.get(pn) ?? []), address])
	}

	return found
}

const readLids = async (sql: Sql, pns: string[]) => {
	const { condition, param } = sql.among('pn', pns)
	const rows = await sql.all(`SELECT lid, pn FROM whatsmeow_lid_map WHERE ${condition}`, [param])
	return new Map((rows as { lid: string; pn: string }[]).map(({ lid, pn }) => [pn, lid]))
}

/** How many addresses are moved at once, as their rows are in memory meanwhile. */
const MOVES = 500

/**
 * Moves the rows of some addresses to the LID. Other accounts can save LIDs at any time, so the ones to use are read
 * once, by the caller: only what was copied may be deleted.
 *
 * @returns the rows that are under the LID now
 */
const moveRows = async (
	sql: Sql,
	device: OwnDevice,
	{ name, column, others }: Table,
	found: Map<string, string[]>,
	lids: Map<string, string>,
	logger: ILogger
) => {
	const targets = new Map<string, string>()
	for (const [pn, lid] of lids) {
		for (const address of found.get(pn) ?? []) {
			targets.set(
				address,
				address.replace(PN_ADDRESS, (_, _pn, hosted, rest) => `${lid}${hosted ? '_129' : '_1'}${rest}`)
			)
		}
	}

	const moved: SqlRow[] = []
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

		const rows = (await select(some)).map(row => ({ ...row, [column]: targets.get(row[column] as string)! }))
		if (name === SENDER_KEYS.name) {
			const keyOf = (row: SqlRow) => `${String(row.chat_id)} ${String(row.sender_id)}`
			const kept = new Map((await select(some.map(address => targets.get(address)!))).map(row => [keyOf(row), row]))
			for (const row of rows) {
				const other = kept.get(keyOf(row))
				if (!other) continue
				try {
					row.sender_key = mergeSenderKeys(other.sender_key as Uint8Array, row.sender_key as Uint8Array)
				} catch {
					logger.warn(
						{ group: row.chat_id },
						'could not read one of two sender keys of a member, keeping the one of the LID'
					)
					row.sender_key = other.sender_key
				}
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
		moved.push(...rows)
	}

	return moved
}

/**
 * Moves sender keys from the phone number of group members to the LID, where both libraries look first once they know
 * it. Two rows of one member become one, as each can have keys that are still needed.
 *
 * @returns the phone numbers whose LID is known, and the group and address of each row that is under the LID now
 */
export const moveSenderKeysToLid = async (sql: Sql, device: OwnDevice, pns: string[], logger: ILogger) => {
	const lids = await readLids(sql, pns)
	const moved = lids.size
		? await moveRows(sql, device, SENDER_KEYS, await findAddresses(sql, device, SENDER_KEYS), lids, logger)
		: []
	return {
		known: new Set(lids.keys()),
		moved: moved.map(row => [row.chat_id, row.sender_id] as [chat: string, sender: string])
	}
}

/** The phone numbers that sessions and sender keys are under. */
export const readPhoneNumbers = async (sql: Sql, device: OwnDevice) =>
	new Set([
		...(await findAddresses(sql, device, SESSIONS)).keys(),
		...(await findAddresses(sql, device, SENDER_KEYS)).keys()
	])

/**
 * Moves everything that is still under a phone number although the LID is known. Go does it when it learns of the LID,
 * but only for the account that is connected.
 *
 * @returns the phone numbers that sessions and sender keys remain under
 */
export const moveAllToLid = async (sql: Sql, device: OwnDevice, logger: ILogger) => {
	const sessions = await findAddresses(sql, device, SESSIONS)
	const senderKeys = await findAddresses(sql, device, SENDER_KEYS)
	const identities = await findAddresses(sql, device, IDENTITIES)
	const pns = [...new Set([sessions, senderKeys, identities].flatMap(found => [...found.keys()]))]
	const lids = pns.length ? await readLids(sql, pns) : new Map<string, string>()
	if (lids.size) {
		await moveRows(sql, device, SESSIONS, sessions, lids, logger)
		await moveRows(sql, device, SENDER_KEYS, senderKeys, lids, logger)
		await moveRows(sql, device, IDENTITIES, identities, lids, logger)
	}

	return new Set([...sessions.keys(), ...senderKeys.keys()].filter(pn => !lids.has(pn)))
}

/** The devices that have a session under their phone number, by phone number. */
export const readPhoneNumberDevices = async (sql: Sql, device: OwnDevice) => {
	const devices = new Map<string, Set<string>>()
	for (const [pn, addresses] of await findAddresses(sql, device, SESSIONS)) {
		devices.set(pn, new Set(addresses.map(address => PN_ADDRESS.exec(address)![4]!)))
	}

	return devices
}
