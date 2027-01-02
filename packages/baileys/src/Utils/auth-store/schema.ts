import type { Sql, SqlDatabase } from './database'

/**
 * The tables that Baileys keeps accounts in. Their names, types and constraints are those of whatsmeow's `store/sqlstore`
 * (https://github.com/tulir/whatsmeow) at schema version 12, so that whatsmeow and its forks can use the same rows. They
 * go on from there with their own upgrades, which only add what Baileys doesn't need. One thing differs: new SQLite files
 * keep `whatsmeow_message_secrets` in its primary key tree (`WITHOUT ROWID`), which every statement works with as well.
 */
const TABLES: Record<string, string> = {
	whatsmeow_device: `
		jid TEXT PRIMARY KEY,
		lid TEXT,
		facebook_uuid uuid,
		registration_id BIGINT NOT NULL CHECK (registration_id >= 0 AND registration_id < 4294967296),
		noise_key bytea NOT NULL CHECK (length(noise_key) = 32),
		identity_key bytea NOT NULL CHECK (length(identity_key) = 32),
		signed_pre_key bytea NOT NULL CHECK (length(signed_pre_key) = 32),
		signed_pre_key_id INTEGER NOT NULL CHECK (signed_pre_key_id >= 0 AND signed_pre_key_id < 16777216),
		signed_pre_key_sig bytea NOT NULL CHECK (length(signed_pre_key_sig) = 64),
		adv_key bytea NOT NULL,
		adv_details bytea NOT NULL,
		adv_account_sig bytea NOT NULL CHECK (length(adv_account_sig) = 64),
		adv_account_sig_key bytea NOT NULL CHECK (length(adv_account_sig_key) = 32),
		adv_device_sig bytea NOT NULL CHECK (length(adv_device_sig) = 64),
		platform TEXT NOT NULL DEFAULT '',
		business_name TEXT NOT NULL DEFAULT '',
		push_name TEXT NOT NULL DEFAULT '',
		lid_migration_ts BIGINT NOT NULL DEFAULT 0`,
	whatsmeow_identity_keys: `
		our_jid TEXT,
		their_id TEXT,
		identity bytea NOT NULL CHECK (length(identity) = 32),
		PRIMARY KEY (our_jid, their_id),
		FOREIGN KEY (our_jid) REFERENCES whatsmeow_device(jid) ON DELETE CASCADE ON UPDATE CASCADE`,
	whatsmeow_pre_keys: `
		jid TEXT,
		key_id INTEGER CHECK (key_id >= 0 AND key_id < 16777216),
		key bytea NOT NULL CHECK (length(key) = 32),
		uploaded BOOLEAN NOT NULL,
		PRIMARY KEY (jid, key_id),
		FOREIGN KEY (jid) REFERENCES whatsmeow_device(jid) ON DELETE CASCADE ON UPDATE CASCADE`,
	whatsmeow_sessions: `
		our_jid TEXT,
		their_id TEXT,
		session bytea,
		PRIMARY KEY (our_jid, their_id),
		FOREIGN KEY (our_jid) REFERENCES whatsmeow_device(jid) ON DELETE CASCADE ON UPDATE CASCADE`,
	whatsmeow_sender_keys: `
		our_jid TEXT,
		chat_id TEXT,
		sender_id TEXT,
		sender_key bytea NOT NULL,
		PRIMARY KEY (our_jid, chat_id, sender_id),
		FOREIGN KEY (our_jid) REFERENCES whatsmeow_device(jid) ON DELETE CASCADE ON UPDATE CASCADE`,
	whatsmeow_app_state_sync_keys: `
		jid TEXT,
		key_id bytea,
		key_data bytea NOT NULL,
		timestamp BIGINT NOT NULL,
		fingerprint bytea NOT NULL,
		PRIMARY KEY (jid, key_id),
		FOREIGN KEY (jid) REFERENCES whatsmeow_device(jid) ON DELETE CASCADE ON UPDATE CASCADE`,
	whatsmeow_app_state_version: `
		jid TEXT,
		name TEXT,
		version BIGINT NOT NULL,
		hash bytea NOT NULL CHECK (length(hash) = 128),
		PRIMARY KEY (jid, name),
		FOREIGN KEY (jid) REFERENCES whatsmeow_device(jid) ON DELETE CASCADE ON UPDATE CASCADE`,
	whatsmeow_app_state_mutation_macs: `
		jid TEXT,
		name TEXT,
		version BIGINT,
		index_mac bytea CHECK (length(index_mac) = 32),
		value_mac bytea NOT NULL CHECK (length(value_mac) = 32),
		PRIMARY KEY (jid, name, version, index_mac),
		FOREIGN KEY (jid, name) REFERENCES whatsmeow_app_state_version(jid, name) ON DELETE CASCADE ON UPDATE CASCADE`,
	whatsmeow_contacts: `
		our_jid TEXT,
		their_jid TEXT,
		first_name TEXT,
		full_name TEXT,
		push_name TEXT,
		business_name TEXT,
		redacted_phone TEXT,
		PRIMARY KEY (our_jid, their_jid),
		FOREIGN KEY (our_jid) REFERENCES whatsmeow_device(jid) ON DELETE CASCADE ON UPDATE CASCADE`,
	whatsmeow_chat_settings: `
		our_jid TEXT,
		chat_jid TEXT,
		muted_until BIGINT NOT NULL DEFAULT 0,
		pinned BOOLEAN NOT NULL DEFAULT false,
		archived BOOLEAN NOT NULL DEFAULT false,
		PRIMARY KEY (our_jid, chat_jid),
		FOREIGN KEY (our_jid) REFERENCES whatsmeow_device(jid) ON DELETE CASCADE ON UPDATE CASCADE`,
	whatsmeow_message_secrets: `
		our_jid TEXT,
		chat_jid TEXT,
		sender_jid TEXT,
		message_id TEXT,
		key bytea NOT NULL,
		PRIMARY KEY (our_jid, chat_jid, sender_jid, message_id),
		FOREIGN KEY (our_jid) REFERENCES whatsmeow_device(jid) ON DELETE CASCADE ON UPDATE CASCADE`,
	whatsmeow_privacy_tokens: `
		our_jid TEXT,
		their_jid TEXT,
		token bytea NOT NULL,
		timestamp BIGINT NOT NULL,
		sender_timestamp BIGINT,
		PRIMARY KEY (our_jid, their_jid)`,
	whatsmeow_lid_map: `
		lid TEXT PRIMARY KEY,
		pn TEXT UNIQUE NOT NULL`,
	whatsmeow_event_buffer: `
		our_jid TEXT NOT NULL,
		ciphertext_hash bytea NOT NULL CHECK (length(ciphertext_hash) = 32),
		plaintext bytea,
		server_timestamp BIGINT NOT NULL,
		insert_timestamp BIGINT NOT NULL,
		PRIMARY KEY (our_jid, ciphertext_hash),
		FOREIGN KEY (our_jid) REFERENCES whatsmeow_device(jid) ON DELETE CASCADE ON UPDATE CASCADE`,
	whatsmeow_version: `
		version INTEGER,
		compat INTEGER`
}

const INDEXES = [
	'CREATE INDEX idx_whatsmeow_privacy_tokens_our_jid_timestamp ON whatsmeow_privacy_tokens (our_jid, timestamp)'
]

/**
 * The version of new databases, and the oldest that Baileys can use. It is not whatsmeow's newest on purpose: whatsmeow
 * upgrades the tables as soon as it opens them, which tells Baileys that someone else may have used the accounts.
 */
const NEW_VERSION = 12
/** The oldest version that can still open the database. All versions known here say 8. */
const COMPAT = 8

/** What Baileys keeps that whatsmeow has no place for. */
const OWN_TABLES: Record<string, string> = {
	// `made_at` is the version of the other tables when Baileys made them, or 0 if they were there already
	baileys_sql_version: `
		version INTEGER NOT NULL,
		made_at INTEGER NOT NULL`,
	baileys_sql_accounts: `
		id TEXT PRIMARY KEY,
		jid TEXT UNIQUE,
		owner TEXT NOT NULL,
		next_pre_key_id INTEGER NOT NULL,
		creds TEXT NOT NULL,
		FOREIGN KEY (jid) REFERENCES whatsmeow_device(jid) ON DELETE CASCADE ON UPDATE CASCADE`,
	baileys_sql_keys: `
		our_jid TEXT NOT NULL,
		type TEXT NOT NULL,
		id TEXT NOT NULL,
		value TEXT NOT NULL,
		PRIMARY KEY (our_jid, type, id),
		FOREIGN KEY (our_jid) REFERENCES whatsmeow_device(jid) ON DELETE CASCADE ON UPDATE CASCADE`
}

const OWN_VERSION = 1

/** Tables of the other SQLite stores of Baileys. */
const OLDER_STORES = ['signal_keys', 'baileys_accounts']

type Upgrade = { adds: string[]; onlyPostgres?: boolean }

const COMMON: Record<number, Upgrade> = {
	13: { adds: ['whatsmeow_retry_buffer'] },
	14: { adds: ['whatsmeow_nct_salt'] },
	15: { adds: ['whatsmeow_device.companion_meta_nonce'] }
}

/**
 * What each later version adds, as `table.column` or the name of a table or index. After 15 the same number means
 * something else in each line, so the number alone says nothing: these have to be there too, and nothing from the other
 * line.
 */
const LINES: Record<number, Upgrade>[] = [
	{ ...COMMON, 16: { adds: ['whatsmeow_chat_settings.wasa_root_secret_id'] } },
	{
		...COMMON,
		16: { adds: ['whatsmeow_sender_keys_sender_idx'] },
		17: {
			adds: [
				'whatsmeow_identity_keys_their_pattern_idx',
				'whatsmeow_sessions_their_pattern_idx',
				'whatsmeow_sender_keys_sender_pattern_idx'
			],
			onlyPostgres: true
		},
		18: { adds: ['whatsmeow_contacts.username'] },
		19: { adds: ['whatsmeow_chat_settings.wasa_root_secret_id'] },
		20: { adds: ['whatsmeow_device.is_hosted'] },
		21: { adds: ['whatsmeow_event_buffer.group_status'] },
		22: { adds: ['whatsmeow_kyber_pre_keys', 'whatsmeow_kyber_state'] }
	}
]

const MARKERS = [...new Set(LINES.flatMap(line => Object.values(line).flatMap(({ adds }) => adds)))]

const columnsOf = (definition: string) => [...definition.matchAll(/^\t*([a-z_]+) /gm)].map(match => match[1]!)

/** The names of tables and indexes that exist, and `table.column` for their columns. */
const readNames = async (sql: Sql): Promise<Set<string>> => {
	const wanted = [
		...Object.keys(TABLES),
		...Object.keys(OWN_TABLES),
		...MARKERS.filter(marker => !marker.includes('.')),
		...OLDER_STORES
	]
	const { condition, param } = sql.among('name', wanted)
	const rows =
		sql.dialect === 'sqlite'
			? await sql.all(
					`SELECT m.name AS name, c.name AS col FROM sqlite_master m LEFT JOIN pragma_table_info(m.name) c WHERE m.${condition}`,
					[param]
				)
			: // `to_regclass` finds a table where the statements of the store will find it
				await sql.all(
					'SELECT wanted.name AS name, a.attname AS col FROM unnest(?::text[]) AS wanted(name) ' +
						'JOIN pg_attribute a ON a.attrelid = to_regclass(wanted.name) WHERE a.attnum > 0 AND NOT a.attisdropped',
					[param]
				)
	return new Set(rows.flatMap(({ name, col }) => [String(name), `${String(name)}.${String(col)}`]))
}

const missingColumns = (names: Set<string>, tables: Record<string, string>) =>
	Object.entries(tables).flatMap(([table, definition]) =>
		columnsOf(definition).flatMap(column => (names.has(`${table}.${column}`) ? [] : [`${table}.${column}`]))
	)

const refuse = (reason: string) => new Error(`${reason} Baileys has not changed anything in it.`)

/** Throws unless the version, the columns and the upgrades are those of a version known here. */
const assertKnownSchema = async (sql: Sql, names: Set<string>) => {
	if (!names.has('whatsmeow_version.compat')) {
		throw refuse('This database has whatsmeow tables but no whatsmeow schema version.')
	}

	const rows = await sql.all('SELECT version, compat FROM whatsmeow_version')
	const version = Number(rows[0]?.version)
	if (rows.length !== 1 || !Number.isInteger(version)) {
		throw refuse('This database has no single whatsmeow schema version.')
	}

	if (version < NEW_VERSION) {
		throw refuse(
			`This database has version ${version} of the whatsmeow schema, and Baileys needs ${NEW_VERSION} or later. ` +
				'Open it once with a current whatsmeow, which upgrades it.'
		)
	}

	const newest = Math.max(...LINES.flatMap(line => Object.keys(line).map(Number)))
	if (version > newest || Number(rows[0]!.compat) !== COMPAT) {
		throw refuse(
			`This database has version ${version} of the whatsmeow schema, which is newer than this version of Baileys knows. ` +
				'Update Baileys.'
		)
	}

	const missing = missingColumns(names, TABLES)
	if (missing.length) {
		throw refuse(`This database says version ${version} of the whatsmeow schema but lacks ${missing.join(', ')}.`)
	}

	const isLine = (line: Record<number, Upgrade>) => {
		const upgrades = Object.entries(line).filter(([, { onlyPostgres }]) => !onlyPostgres || sql.dialect === 'postgres')
		const expected = new Set(upgrades.flatMap(([number, { adds }]) => (Number(number) <= version ? adds : [])))
		return (
			version in { [NEW_VERSION]: 0, ...line } && MARKERS.every(marker => names.has(marker) === expected.has(marker))
		)
	}

	if (!LINES.some(isLine)) {
		throw refuse(
			`This database says version ${version} of the whatsmeow schema, but its tables fit no version ${version} that Baileys ` +
				'knows. Either it is newer, or two libraries with different upgrades have both changed it.'
		)
	}
}

/** Whether no other library has opened the database since Baileys made it. */
export const isOnlyOurs = async (sql: Sql): Promise<boolean> =>
	(
		await sql.all(
			'SELECT 1 AS found FROM whatsmeow_version JOIN baileys_sql_version ON made_at = whatsmeow_version.version'
		)
	).length > 0

const createTables = async (sql: Sql, tables: Record<string, string>) => {
	for (const [table, definition] of Object.entries(tables)) {
		// Each message adds a row here. Keep it in the primary key tree instead of writing a second tree as well.
		const storage =
			sql.dialect === 'sqlite' && (table === 'baileys_sql_keys' || table === 'whatsmeow_message_secrets')
				? ' WITHOUT ROWID'
				: ''
		await sql.run(`CREATE TABLE ${table} (${definition}\n)${storage}`)
	}
}

/** Any number works, as long as every process takes the same lock. */
const SCHEMA_LOCK = 7_221_506_815

/**
 * Checks the database, and creates what is missing. Existing whatsmeow tables are never changed, and before anything
 * is created everything is checked.
 *
 * @returns whether it has the tables of a fork for post-quantum sessions
 */
export const prepareSchema = (db: SqlDatabase): Promise<{ hasKyberState: boolean }> =>
	db.transaction(
		async sql => {
			// two processes can start on the same empty database
			if (sql.dialect === 'postgres') await sql.run('SELECT pg_advisory_xact_lock(?)', [SCHEMA_LOCK])
			const names = await readNames(sql)
			const exists = (tables: Record<string, string>) => Object.keys(tables).some(table => names.has(table))
			if (exists(OWN_TABLES)) {
				const rows = names.has('baileys_sql_version') ? await sql.all('SELECT version FROM baileys_sql_version') : []
				if (rows.length !== 1 || Number(rows[0]!.version) !== OWN_VERSION) {
					throw refuse('The Baileys tables in this database are from another version of Baileys. Update Baileys.')
				}

				const missing = missingColumns(names, OWN_TABLES)
				if (missing.length) throw refuse(`This database lacks ${missing.join(', ')}, which Baileys had made.`)
			}

			// it would look like a store without accounts
			if (sql.dialect === 'sqlite' && !exists(OWN_TABLES) && OLDER_STORES.some(table => names.has(table))) {
				throw refuse(
					'This file is from another store of Baileys. Open a new file here, and copy each account with `importAccount()`.'
				)
			}

			const hasWhatsmeowTables = exists(TABLES) || MARKERS.some(marker => names.has(marker))
			if (hasWhatsmeowTables) await assertKnownSchema(sql, names)
			if (!hasWhatsmeowTables) {
				await createTables(sql, TABLES)
				for (const index of INDEXES) await sql.run(index)
				await sql.run('INSERT INTO whatsmeow_version (version, compat) VALUES (?, ?)', [NEW_VERSION, COMPAT])
			}

			if (!exists(OWN_TABLES)) {
				await createTables(sql, OWN_TABLES)
				await sql.run('INSERT INTO baileys_sql_version (version, made_at) VALUES (?, ?)', [
					OWN_VERSION,
					hasWhatsmeowTables ? 0 : NEW_VERSION
				])
			}

			return { hasKyberState: names.has('whatsmeow_kyber_state') }
		},
		{ isLong: true }
	)
