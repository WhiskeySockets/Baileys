import type { AuthenticationCreds, KeyPair } from '../../Types'
import { jidDecode, WAJIDDomains } from '../../WABinary'
import { newestAppStateSyncKeyId } from '../app-state'
import { initAuthCreds } from '../auth-utils'
import { Curve } from '../crypto'
import { BufferJSON } from '../generics'
import { createSignalIdentity } from '../signal'
import type { Sql, SqlRow, SqlValue } from './database'

/** The columns that Baileys keeps up to date. whatsmeow sets the others itself. */
const COLUMNS = [
	'lid',
	'registration_id',
	'noise_key',
	'identity_key',
	'signed_pre_key',
	'signed_pre_key_id',
	'signed_pre_key_sig',
	'adv_key',
	'adv_details',
	'adv_account_sig',
	'adv_account_sig_key',
	'adv_device_sig',
	'platform',
	'push_name'
] as const

const UPDATE_DEVICE =
	`ON CONFLICT (jid) DO UPDATE SET ${COLUMNS.map(name => `${name} = excluded.${name}`).join(', ')} ` +
	`WHERE ${COLUMNS.map(name => `whatsmeow_device.${name} IS DISTINCT FROM excluded.${name}`).join(' OR ')}`

/** Credentials with a linked phone. After a pairing code was requested, `me` alone says nothing. */
export const isPaired = (creds: AuthenticationCreds) => !!creds.me?.id && !!creds.account

/** Drivers return bytes as a `Buffer`, another view, an `ArrayBuffer` or a plain array. */
export const bytesOf = (value: unknown) => Buffer.from(value as Uint8Array)

/** The base point of Curve25519. A shared key with it is the public key. */
const BASE_POINT = Buffer.from([9, ...Buffer.alloc(31)])

/** whatsmeow stores only private keys. */
export const keyPairOf = (value: unknown): KeyPair => {
	const key = bytesOf(value)
	return { private: key, public: Curve.sharedKey(key, BASE_POINT) }
}

/** The address of a device as whatsmeow writes it: `user:device`, with the kind of address after the user. */
export const addressOf = (jid: string) => {
	const { user = '', domainType, device = 0 } = jidDecode(jid) ?? {}
	return `${user}${domainType && domainType !== WAJIDDomains.WHATSAPP ? `_${domainType}` : ''}:${device}`
}

/** What the columns of whatsmeow already say, so that one of the two can't be outdated. */
const IN_COLUMNS = [
	'noiseKey',
	'signedIdentityKey',
	'registrationId',
	'advSecretKey',
	'account',
	'platform',
	'signedPreKey'
] as const satisfies (keyof AuthenticationCreds)[]
type StoredCreds = Omit<AuthenticationCreds, (typeof IN_COLUMNS)[number]> & {
	signedPreKey: { keyId: number; timestampS?: number }
}

export const encodeCreds = (creds: AuthenticationCreds) => {
	if (!isPaired(creds)) return JSON.stringify(creds, BufferJSON.replacer)
	const inColumns = new Set<string>(IN_COLUMNS)
	const others = Object.entries(creds).filter(([name]) => !inColumns.has(name))
	const { keyId, timestampS } = creds.signedPreKey
	return JSON.stringify({ ...Object.fromEntries(others), signedPreKey: { keyId, timestampS } }, BufferJSON.replacer)
}

/** Reads the credentials of an account that isn't paired yet. */
export const decodeCreds = (text: string): AuthenticationCreds => JSON.parse(text, BufferJSON.reviver)

/**
 * The credentials of a paired account: the device of whatsmeow, and what only Baileys knows.
 *
 * @param text - what `encodeCreds` made, if Baileys opened the account before
 */
export const credsFromDevice = (device: SqlRow, text: string | undefined): AuthenticationCreds => {
	const stored = text === undefined ? undefined : (JSON.parse(text, BufferJSON.reviver) as StoredCreds)
	const { jid, lid } = device as { jid: string; lid: string | null }
	const accountSignatureKey = bytesOf(device.adv_account_sig_key)
	const keyId = Number(device.signed_pre_key_id)
	const timestampS = stored?.signedPreKey?.keyId === keyId ? stored.signedPreKey.timestampS : undefined
	const name = (device.push_name || stored?.me?.name || device.business_name || undefined) as string | undefined
	return {
		// Apps ask for a pairing code while `registered` is false, and that would overwrite `me`.
		...(stored ?? { ...initAuthCreds(), registered: true }),
		me: { ...stored?.me, id: jid, ...(lid ? { lid } : {}), ...(name === undefined ? {} : { name }) },
		signalIdentities: stored?.signalIdentities ?? [createSignalIdentity(lid || jid, accountSignatureKey)],
		noiseKey: keyPairOf(device.noise_key),
		signedIdentityKey: keyPairOf(device.identity_key),
		registrationId: Number(device.registration_id),
		signedPreKey: {
			keyId,
			keyPair: keyPairOf(device.signed_pre_key),
			signature: bytesOf(device.signed_pre_key_sig),
			...(timestampS === undefined ? {} : { timestampS })
		},
		advSecretKey: bytesOf(device.adv_key).toString('base64'),
		account: {
			details: bytesOf(device.adv_details),
			accountSignature: bytesOf(device.adv_account_sig),
			accountSignatureKey,
			deviceSignature: bytesOf(device.adv_device_sig)
		},
		platform: (device.platform as string) || undefined
	}
}

const CATCH_UP_SQL =
	'SELECT 0 AS src, CAST(MAX(key_id) AS TEXT) AS val, NULL AS bytes FROM whatsmeow_pre_keys WHERE jid = ? ' +
	'UNION ALL SELECT 1 AS src, NULL AS val, key_id AS bytes FROM whatsmeow_app_state_sync_keys WHERE jid = ? ' +
	'UNION ALL SELECT 2 AS src, name AS val, NULL AS bytes FROM (SELECT name FROM whatsmeow_app_state_version WHERE jid = ? LIMIT 1) v'

/** Applies catch-up values read from the database to `creds`. */
export const applyCatchUp = (
	creds: AuthenticationCreds,
	storedNextId: number,
	highestId: number,
	keyIds: string[],
	hasVersion: boolean
) => {
	// An ID that was used before would replace a key that someone may still use.
	creds.nextPreKeyId = Math.max(creds.nextPreKeyId, storedNextId, highestId + 1)
	// Whether keys below this one reached the server is not known here, so they are not offered to it again.
	creds.firstUnuploadedPreKeyId = creds.nextPreKeyId
	creds.myAppStateKeyId = newestAppStateSyncKeyId(creds.myAppStateKeyId, keyIds)
	// With 0, the first login waits for a history sync that Go already had.
	if (hasVersion) creds.accountSyncCounter ||= 1
}

/** Completes credentials with what the keys in the database say, as Go may have used the account since. */
export const catchUp = async (sql: Sql, creds: AuthenticationCreds, jid: string, storedNextId: number) => {
	if (sql.dialect === 'sqlite') {
		const [highest] = await sql.all('SELECT MAX(key_id) AS id FROM whatsmeow_pre_keys WHERE jid = ?', [jid])
		const keys = await sql.all('SELECT key_id FROM whatsmeow_app_state_sync_keys WHERE jid = ?', [jid])
		const [version] = await sql.all('SELECT name FROM whatsmeow_app_state_version WHERE jid = ? LIMIT 1', [jid])
		applyCatchUp(
			creds,
			storedNextId,
			Number(highest?.id ?? 0),
			keys.map(row => bytesOf(row.key_id).toString('base64')),
			!!version
		)
		return
	}

	const rows = await sql.all(CATCH_UP_SQL, [jid, jid, jid])
	let highestId = 0
	const keyIds: string[] = []
	let hasVersion = false
	for (const row of rows) {
		const src = Number(row.src)
		if (src === 0) {
			// a driver can also give `undefined` for NULL
			highestId = Number(row.val ?? 0)
		} else if (src === 1) {
			keyIds.push(bytesOf(row.bytes).toString('base64'))
		} else {
			hasVersion = true
		}
	}

	applyCatchUp(creds, storedNextId, highestId, keyIds, hasVersion)
}

/** Whether a `whatsmeow_device` row already has the exact column values of `values` (`IS NOT DISTINCT FROM`). */
export const deviceMatches = (row: SqlRow, values: SqlValue[]): boolean => {
	for (let i = 0; i < COLUMNS.length; i++) {
		const actual = row[COLUMNS[i]!]
		const expected = values[i]
		if (expected instanceof Uint8Array) {
			if (!actual || !bytesOf(actual).equals(expected)) return false
		} else if (typeof expected === 'number') {
			if (actual === null || actual === undefined || Number(actual) !== expected) return false
		} else if ((actual ?? null) !== expected) {
			return false
		}
	}

	return true
}

const requireBytes = (value: Uint8Array | null | undefined, length?: number) => {
	if (!value?.length || (length && value.length !== length)) {
		throw new Error('The credentials are incomplete, so whatsmeow could not use this account')
	}

	// a copy, as this can be saved later
	return Buffer.from(value)
}

export type DeviceRow = { jid: string; identity: Uint8Array; values: SqlValue[] }

/** Credentials as they were at one moment. They can change while a save waits for its turn. */
export type SavedCreds = {
	text: string
	nextPreKeyId: number
	/** Once they are paired. */
	device?: DeviceRow
}

/** Whether two snapshots have the same `whatsmeow_device` key and column values. */
export const sameDevice = (a: SavedCreds | undefined, b: SavedCreds): boolean => {
	if (!a || a.device?.jid !== b.device?.jid) return false
	const [da, db] = [a.device, b.device]
	return (
		!da ||
		da.values.every((v, i) =>
			v instanceof Uint8Array ? bytesOf(v).equals(bytesOf(db!.values[i])) : v === db!.values[i]
		)
	)
}

export const snapshotCreds = (creds: AuthenticationCreds): SavedCreds => ({
	text: encodeCreds(creds),
	nextPreKeyId: creds.nextPreKeyId,
	device: isPaired(creds) ? deviceRow(creds) : undefined
})

const deviceRow = (creds: AuthenticationCreds): DeviceRow => {
	const { signedPreKey, account } = creds
	const identity = requireBytes(creds.signedIdentityKey.private, 32)
	const values: SqlValue[] = [
		creds.me!.lid || null,
		creds.registrationId,
		requireBytes(creds.noiseKey.private, 32),
		identity,
		requireBytes(signedPreKey.keyPair.private, 32),
		signedPreKey.keyId,
		requireBytes(signedPreKey.signature, 64),
		requireBytes(Buffer.from(creds.advSecretKey, 'base64')),
		requireBytes(account!.details),
		requireBytes(account!.accountSignature, 64),
		requireBytes(account!.accountSignatureKey, 32),
		requireBytes(account!.deviceSignature, 64),
		creds.platform ?? '',
		creds.me!.name ?? ''
	]
	return { jid: creds.me!.id, identity, values }
}

/** Whether the database still has this device, and not one that the phone linked later under the same JID. */
export const hasDevice = async (sql: Sql, jid: string, identity: Buffer) => {
	const [device] = await sql.all('SELECT identity_key FROM whatsmeow_device WHERE jid = ?', [jid])
	return !!device && bytesOf(device.identity_key).equals(identity)
}

/** Adds a device. Unlike `saveDevice` this fails if there is one with the JID, also if another process was faster. */
export const addDevice = (sql: Sql, { jid, values }: DeviceRow) =>
	sql.insert('whatsmeow_device', ['jid', ...COLUMNS], [[jid, ...values]], '')

/** Saves the device of paired credentials. If the phone linked the same JID anew, everything of the old device goes. */
export const saveDevice = async (sql: Sql, { jid, identity, values }: DeviceRow, accountId: string) => {
	const [before] = await sql.all(
		'SELECT d.identity_key, a.id FROM whatsmeow_device d LEFT JOIN baileys_sql_accounts a ON a.jid = d.jid WHERE d.jid = ?',
		[jid]
	)
	if (before) {
		if (!bytesOf(before.identity_key).equals(identity)) {
			// or the account would go with the device
			await sql.run('UPDATE baileys_sql_accounts SET jid = NULL WHERE id = ?', [accountId])
			await deleteDevice(sql, jid)
		} else if ((before.id ?? accountId) !== accountId) {
			throw new Error('This device is already in the database, under another account ID')
		}
	}

	await sql.insert('whatsmeow_device', ['jid', ...COLUMNS], [[jid, ...values]], UPDATE_DEVICE)
}

/** Deletes a device with all its keys, and the account in Baileys' own table. */
export const deleteDevice = async (sql: Sql, jid: string) => {
	// the only table that doesn't follow the device
	await sql.run('DELETE FROM whatsmeow_privacy_tokens WHERE our_jid = ?', [jid])
	await sql.run('DELETE FROM whatsmeow_device WHERE jid = ?', [jid])
}
