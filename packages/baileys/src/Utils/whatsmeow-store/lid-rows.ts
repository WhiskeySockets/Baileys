import type { ILogger } from '../logger'
import type { Sql } from './database'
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

/** Contacts have an address by phone number and one by LID. Businesses that Meta hosts have two of their own. */
const SUFFIXES = [
	{ pn: '', lid: '_1' },
	{ pn: '_128', lid: '_129' }
]

/** What comes before and after the `:` of an address. */
const partsOf = ({ dialect }: Sql, column: string) => {
	const find = dialect === 'sqlite' ? 'instr' : 'strpos'
	return {
		user: dialect === 'sqlite' ? `substr(${column}, 1, instr(${column}, ':') - 1)` : `split_part(${column}, ':', 1)`,
		rest: `substr(${column}, ${find}(${column}, ':'))`,
		contains: (text: string, part: string) => `${find}(${text}, '${part}') > 0`
	}
}

const byPhoneNumber = (sql: Sql, { name, column }: Table) => {
	const { user, contains } = partsOf(sql, column)
	// our own keys for a group stay where Baileys looks for them
	return {
		user,
		where: `FROM ${name} WHERE our_jid = ? AND ${column} <> ? AND (NOT ${contains(user, '_')} OR ${contains(user, '_128')})`
	}
}

/** The phone numbers that a table has rows under. */
const phoneNumbersIn = async (sql: Sql, device: OwnDevice, table: Table) => {
	const { user, where } = byPhoneNumber(sql, table)
	const rows = await sql.all(`SELECT DISTINCT ${user} AS pn ${where}`, [device.jid, device.address])
	return new Set(rows.map(({ pn }) => (pn as string).split('_')[0]!))
}

const moveRows = async (
	sql: Sql,
	device: OwnDevice,
	{ name, column, others }: Table,
	pns: string[],
	logger: ILogger
) => {
	const { user, rest } = partsOf(sql, `s.${column}`)
	const only = sql.among('m.pn', pns)
	const params = [device.jid, device.address, only.param]
	for (const { pn, lid } of SUFFIXES) {
		const target = `m.lid || '${lid}' || ${rest}`
		// the first condition can use the index of the map, the second one is exact
		const mapped = `m.pn = replace(${user}, '${pn || ':'}', '') AND ${user} = m.pn || '${pn}'`
		const rows = `FROM ${name} s JOIN whatsmeow_lid_map m ON ${mapped}`
		const where = `WHERE s.our_jid = ? AND s.${column} <> ? AND ${only.condition}`
		if (name === SENDER_KEYS.name) {
			const both = await sql.all(
				`SELECT s.chat_id AS chat, ${target} AS sender, s.sender_key AS moved, t.sender_key AS kept ${rows} ` +
					`JOIN ${name} t ON t.our_jid = s.our_jid AND t.chat_id = s.chat_id AND t.sender_id = ${target} ${where}`,
				params
			)
			for (const { chat, sender, moved, kept } of both) {
				let merged: Buffer
				try {
					merged = mergeSenderKeys(kept as Uint8Array, moved as Uint8Array)
				} catch {
					logger.warn({ group: chat }, 'could not read one of two sender keys of a member, keeping the one of the LID')
					continue
				}

				await sql.run(`UPDATE ${name} SET sender_key = ? WHERE our_jid = ? AND chat_id = ? AND sender_id = ?`, [
					merged,
					device.jid,
					chat as string,
					sender as string
				])
			}
		}

		await sql.run(
			`INSERT INTO ${name} (our_jid, ${column}, ${others.join(', ')}) ` +
				`SELECT s.our_jid, ${target}, ${others.map(other => `s.${other}`).join(', ')} ${rows} ${where} ON CONFLICT DO NOTHING`,
			params
		)
		await sql.run(`DELETE FROM ${name} WHERE our_jid = ? AND ${column} IN (SELECT s.${column} ${rows} ${where})`, [
			device.jid,
			...params
		])
	}
}

/**
 * Moves sender keys from the phone number of group members to the LID, where both libraries look first once they know
 * it. Two rows of one member become one, as each can have keys that are still needed.
 */
export const moveSenderKeysToLid = (sql: Sql, device: OwnDevice, pns: string[], logger: ILogger) =>
	moveRows(sql, device, SENDER_KEYS, pns, logger)

/**
 * Moves everything that is still under a phone number although the LID is known. Go does it when it learns of the LID,
 * but only for the account that is connected. Of two sessions the one under the LID wins.
 *
 * @returns the phone numbers that sessions and sender keys remain under
 */
export const moveAllToLid = async (sql: Sql, device: OwnDevice, logger: ILogger) => {
	const remaining: Set<string>[] = []
	for (const table of [SESSIONS, SENDER_KEYS, IDENTITIES]) {
		const pns = await phoneNumbersIn(sql, device, table)
		if (pns.size) {
			const { condition, param } = sql.among('pn', [...pns])
			const known = (await sql.all(`SELECT pn FROM whatsmeow_lid_map WHERE ${condition}`, [param])).map(
				({ pn }) => pn as string
			)
			if (known.length) await moveRows(sql, device, table, known, logger)
			for (const pn of known) pns.delete(pn)
		}

		remaining.push(pns)
	}

	return { sessions: remaining[0]!, senderKeys: remaining[1]! }
}

/** The devices that have a session under their phone number, by phone number. */
export const readPhoneNumberDevices = async (sql: Sql, device: OwnDevice) => {
	const { where } = byPhoneNumber(sql, SESSIONS)
	const rows = await sql.all(`SELECT their_id ${where}`, [device.jid, device.address])
	const devices = new Map<string, Set<string>>()
	for (const row of rows) {
		const match = /^(\d+)(?:_128)?:(\d+)/.exec(row.their_id as string)
		if (!match) continue
		const known = devices.get(match[1]!) ?? new Set()
		devices.set(match[1]!, known.add(match[2]!))
	}

	return devices
}
