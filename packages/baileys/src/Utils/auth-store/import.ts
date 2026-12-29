import type { SignalDataSet, SignalKeyStore } from '../../Types'
import { KEY_TYPES } from '../key-types'
import type { Sql } from './database'
import { pairLids } from './keys'

const REVERSE = '_reverse'

/** Reads every record of another key store. */
export const readAll = async (keys: SignalKeyStore): Promise<SignalDataSet> => {
	if (!keys.list) throw new Error('The key store to copy from has no `list()`')
	const data: Partial<Record<keyof SignalDataSet, Record<string, unknown>>> = {}
	for (const type of KEY_TYPES) {
		// our own keys for groups are made anew, so nobody has them yet
		if (type === 'sender-key-memory') continue
		const records: (readonly [id: string, value: unknown])[] = []
		for await (const record of keys.list(type)) records.push(record)
		// unlike an assignment, this also works for the ID `__proto__`
		data[type] = Object.fromEntries(records)
	}

	return data as SignalDataSet
}

/** The phone number in the ID of a record that moves once its LID is known. */
const phoneNumberOf = (type: string, id: string) => {
	const address = type === 'sender-key' ? id.split('::')[1] : id
	return /^(\d+)(?:_128)?(?:\.|$)/.exec(address ?? '')?.[1]
}

/**
 * Saves the LIDs that the store doesn't know yet, and leaves out what it knows better. All accounts share the LIDs, so
 * where the imported ones say something else, the store keeps its own. What is saved under such a phone number would
 * then move to the LID of someone else, so it is left out too. The next message of that contact makes a new session.
 *
 * @returns the other records to save, the LIDs that hold now, and how many contacts have another LID here
 */
export const importLids = async (sql: Sql, { 'lid-mapping': mapping, ...data }: SignalDataSet) => {
	const lidOf = new Map<string, string>()
	const pnOf = new Map<string, string>()
	for (const [id, value] of Object.entries(mapping ?? {})) {
		if (!value) continue
		if (id.endsWith(REVERSE)) pnOf.set(id.slice(0, -REVERSE.length), value)
		else lidOf.set(id, value)
	}

	// what an older LID left behind must not count as another one for the same number
	for (const [lid, pn] of pnOf) if ((lidOf.get(pn) ?? lid) !== lid) pnOf.delete(lid)

	const pairs = [...lidOf, ...[...pnOf].map(([lid, pn]) => [pn, lid] as const)]
	const lids: Record<string, string> = {}
	if (!pairs.length) return { data, lids, conflicts: 0 }

	// Another process can save LIDs at the same time. So this first adds what is missing, and then reads what holds. The
	// order keeps two of them from waiting for each other.
	const { pairs: both, onlyReverse } = pairLids(lidOf, pnOf)
	const missing = [...both, ...onlyReverse].sort(([a], [b]) => (a < b ? -1 : 1))
	await sql.insert('whatsmeow_lid_map', ['lid', 'pn'], missing, 'ON CONFLICT DO NOTHING')
	const { condition, param } = sql.among('pn', [...new Set(pairs.map(([pn]) => pn))])
	const stored = (await sql.all(
		`SELECT lid, pn FROM whatsmeow_lid_map WHERE ${condition} ORDER BY lid` +
			(sql.dialect === 'postgres' ? ' FOR UPDATE' : ''),
		[param]
	)) as { lid: string; pn: string }[]
	const storedLidOf = new Map(stored.map(({ lid, pn }) => [pn, lid]))
	const others = new Set<string>()
	for (const [pn, lid] of pairs) {
		const known = storedLidOf.get(pn)
		if (known === lid) lids[pn] = lid
		// without a LID here, everything stays under the phone number until Baileys learns it
		else if (known !== undefined) others.add(pn)
	}

	for (const type of ['session', 'identity-key', 'sender-key'] as const) {
		if (!others.size) break
		const records = Object.entries(data[type] ?? {}).filter(([id]) => !others.has(phoneNumberOf(type, id) ?? ''))
		Object.assign(data, { [type]: Object.fromEntries(records) })
	}

	return { data, lids, conflicts: others.size }
}
