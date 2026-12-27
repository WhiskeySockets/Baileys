import type { SignalDataSet, SignalKeyStore } from '../../Types'
import { KEY_TYPES } from '../key-types'
import type { Sql } from './database'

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
 * Leaves out what the store knows better. All accounts share the LIDs, so where the imported ones say something else,
 * the others keep theirs. What is saved under such a phone number would then move to the LID of someone else, so it is
 * left out too. The next message of that contact makes a new session.
 *
 * @returns what to save, and how many contacts have another LID here
 */
export const withoutLidConflicts = async (sql: Sql, data: SignalDataSet) => {
	const pairs = Object.entries(data['lid-mapping'] ?? {}).flatMap(([id, value]) => {
		if (!value) return []
		const [pn, lid] = id.endsWith(REVERSE) ? [value, id.slice(0, -REVERSE.length)] : [id, value]
		return [{ id, value, pn, lid }]
	})
	if (!pairs.length) return { kept: data, conflicts: 0 }

	const lids = sql.among('lid', [...new Set(pairs.map(({ lid }) => lid))])
	const pns = sql.among('pn', [...new Set(pairs.map(({ pn }) => pn))])
	const stored = (await sql.all(
		`SELECT lid, pn FROM whatsmeow_lid_map WHERE ${lids.condition} OR ${pns.condition} ORDER BY lid` +
			(sql.dialect === 'postgres' ? ' FOR UPDATE' : ''),
		[lids.param, pns.param]
	)) as { lid: string; pn: string }[]
	const lidOf = new Map(stored.map(({ lid, pn }) => [pn, lid]))
	const pnOf = new Map(stored.map(({ lid, pn }) => [lid, pn]))
	const others = new Set(
		pairs.filter(({ pn, lid }) => (lidOf.get(pn) ?? lid) !== lid || (pnOf.get(lid) ?? pn) !== pn).map(({ pn }) => pn)
	)
	if (!others.size) return { kept: data, conflicts: 0 }

	const kept: SignalDataSet = {
		...data,
		'lid-mapping': Object.fromEntries(pairs.filter(({ pn }) => !others.has(pn)).map(({ id, value }) => [id, value]))
	}
	for (const type of ['session', 'identity-key', 'sender-key'] as const) {
		const records = Object.entries(data[type] ?? {}).filter(([id]) => !others.has(phoneNumberOf(type, id) ?? ''))
		Object.assign(kept, { [type]: Object.fromEntries(records) })
	}

	return { kept, conflicts: others.size }
}
