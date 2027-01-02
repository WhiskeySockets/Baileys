import { afterEach, beforeEach, describe, expect, it } from '@jest/globals'
import { ALL_DATABASES, dump, FIXTURE, insertFixture, type TestDatabase } from '../../TestUtils/auth-database'

describe.each(ALL_DATABASES)('the tables in %s', (_, makeDatabase) => {
	let database: TestDatabase
	beforeEach(async () => {
		database = await makeDatabase()
	})
	afterEach(() => database.drop())

	const open = async () => (await database.openStore()).close()
	const run = async (...statements: string[]) => {
		for (const statement of statements) await database.query(statement)
	}

	/** Every table and index, with its columns. */
	const readSchema = () =>
		database.query(
			database.dialect === 'sqlite'
				? 'SELECT type, name, sql FROM sqlite_master ORDER BY type, name'
				: "SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_schema = 'public' ORDER BY 1, 2"
		)

	const setVersion = (version: number, compat = 8) =>
		run(`UPDATE whatsmeow_version SET version = ${version}, compat = ${compat}`)
	const isPostgres = () => database.dialect === 'postgres'

	/** What whatsmeow's own upgrade to 16 adds. */
	const WASA = 'ALTER TABLE whatsmeow_chat_settings ADD COLUMN wasa_root_secret_id bytea'
	/** What the upgrades after 15 of forks add, from 16 on. */
	const forkUpgrades = () => [
		['CREATE INDEX whatsmeow_sender_keys_sender_idx ON whatsmeow_sender_keys (our_jid, sender_id)'],
		isPostgres()
			? [
					'CREATE INDEX whatsmeow_identity_keys_their_pattern_idx ON whatsmeow_identity_keys (our_jid, their_id text_pattern_ops)',
					'CREATE INDEX whatsmeow_sessions_their_pattern_idx ON whatsmeow_sessions (our_jid, their_id text_pattern_ops)',
					'CREATE INDEX whatsmeow_sender_keys_sender_pattern_idx ON whatsmeow_sender_keys (our_jid, sender_id text_pattern_ops)'
				]
			: [],
		['ALTER TABLE whatsmeow_contacts ADD COLUMN username TEXT'],
		[WASA],
		['ALTER TABLE whatsmeow_device ADD COLUMN is_hosted BOOLEAN NOT NULL DEFAULT false'],
		['ALTER TABLE whatsmeow_event_buffer ADD COLUMN group_status BOOLEAN NOT NULL DEFAULT false'],
		[
			'CREATE TABLE whatsmeow_kyber_pre_keys (jid TEXT, key_id INTEGER)',
			'CREATE TABLE whatsmeow_kyber_state (jid TEXT PRIMARY KEY, migrated BOOLEAN NOT NULL DEFAULT false)'
		]
	]

	it('are made at version 12 in an empty database, next to those of the app', async () => {
		await run('CREATE TABLE of_the_app (id TEXT)', "INSERT INTO of_the_app VALUES ('mine')")
		await open()
		const contents = await dump(database)
		expect(contents.whatsmeow_version).toEqual([JSON.stringify({ version: '12', compat: '8' })])
		expect(contents.baileys_sql_version).toEqual([JSON.stringify({ version: '1', made_at: '12' })])
		expect(contents.of_the_app).toEqual([JSON.stringify({ id: 'mine' })])
		const schema = await readSchema()
		await open()
		expect(await readSchema()).toEqual(schema)
		expect(await dump(database)).toEqual(contents)
		if (database.dialect === 'sqlite') {
			const sqlByTable = new Map(
				schema.filter(row => row.type === 'table').map(row => [String(row.name), String(row.sql)])
			)
			expect(sqlByTable.get('baileys_sql_keys')).toMatch(/WITHOUT ROWID$/i)
			expect(sqlByTable.get('whatsmeow_message_secrets')).toMatch(/WITHOUT ROWID$/i)
		}
	})

	it('are made once when two stores open an empty database together', async () => {
		const stores = await Promise.all([database.openStore(), database.openStore()])
		const accounts = await Promise.all(stores.map((store, i) => store.account(`account ${i}`)))
		await Promise.all(accounts.map(({ saveCreds }) => saveCreds()))
		await Promise.all(stores.map(store => store.close()))
		expect((await dump(database)).whatsmeow_version).toHaveLength(1)
	})

	it('of whatsmeow 16 are used as they are', async () => {
		await insertFixture(database)
		await run(WASA)
		await setVersion(16)
		const schema = await readSchema()
		const store = await database.openStore()
		const { state } = await store.account(FIXTURE.jid)
		expect(state.creds.me?.id).toBe(FIXTURE.jid)
		await store.close()
		expect(await readSchema()).toEqual(schema)
	})

	it('of forks are used as they are, at every version', async () => {
		await insertFixture(database)
		for (const [i, statements] of forkUpgrades().entries()) {
			await run(...statements)
			await setVersion(16 + i)
			const schema = await readSchema()
			const store = await database.openStore()
			await store.account(FIXTURE.jid)
			await store.close()
			expect(await readSchema()).toEqual(schema)
		}
	})

	it('of a fork are told that there are sessions to turn into post-quantum ones', async () => {
		await insertFixture(database)
		await run(
			...forkUpgrades().flat(),
			`INSERT INTO whatsmeow_kyber_state (jid, migrated) VALUES ('${FIXTURE.jid}', true)`
		)
		await setVersion(22)
		const store = await database.openStore()
		await store.account(FIXTURE.jid, { readOnly: true })
		expect(await database.query('SELECT migrated FROM whatsmeow_kyber_state WHERE migrated')).toHaveLength(1)
		await store.account(FIXTURE.jid)
		expect(await database.query('SELECT migrated FROM whatsmeow_kyber_state WHERE migrated')).toHaveLength(0)
		await store.close()
	})

	describe('are left alone, with an error,', () => {
		/** Runs the statements on a good database, and expects that opening it fails and changes nothing. */
		const expectRefused = async (reason: RegExp, ...statements: string[]) => {
			await insertFixture(database)
			// as if Baileys had never been here, so that it would create its own tables
			await run('DROP TABLE baileys_sql_keys', 'DROP TABLE baileys_sql_accounts', 'DROP TABLE baileys_sql_version')
			await run(...statements)
			const before = [await readSchema(), await dump(database)]
			await expect(database.openStore()).rejects.toThrow(reason)
			await expect(database.openStore()).rejects.toThrow('Baileys has not changed anything in it')
			expect([await readSchema(), await dump(database)]).toEqual(before)
		}

		it('when they are older', () => expectRefused(/version 11 .*Open it once with a current whatsmeow/, versionIs(11)))
		it('when they are newer', () => expectRefused(/version 23 .*Update Baileys/, versionIs(23)))
		it('when something newer says that old versions cannot open them', () =>
			expectRefused(/newer than this version of Baileys knows/, versionIs(15, 16)))

		it('when whatsmeow has an upgrade that only forks had so far', () =>
			expectRefused(/version 17 .*fit no version 17/, WASA, versionIs(17)))

		it('when the version is that of one line and the tables are of the other', async () => {
			await expectRefused(/fit no version 18/, WASA, versionIs(18))
		})

		it('when two libraries have both upgraded them', () =>
			expectRefused(/fit no version 16/, WASA, ...forkUpgrades()[0]!, versionIs(16)))

		it('when an upgrade is missing', () => expectRefused(/fit no version 16/, versionIs(16)))
		it('when an upgrade is there that the version does not have', () => expectRefused(/fit no version 15/, WASA))
		it('when a column is missing', () =>
			expectRefused(
				/lacks whatsmeow_device\.lid_migration_ts/,
				'ALTER TABLE whatsmeow_device DROP COLUMN lid_migration_ts'
			))
		it('when a table is missing', () => expectRefused(/fit no version 15/, 'DROP TABLE whatsmeow_nct_salt'))
		it('when there is no version', () => expectRefused(/no single/, 'DELETE FROM whatsmeow_version'))
		it('when there are two versions', () =>
			expectRefused(/no single/, 'INSERT INTO whatsmeow_version (version, compat) VALUES (15, 8)'))
		it('when there is no table with the version', () =>
			expectRefused(/no whatsmeow schema version/, 'DROP TABLE whatsmeow_version'))

		it.each(['signal_keys', 'baileys_accounts'])('when it is a file of another store, with %s', async table => {
			if (isPostgres()) return
			await run(`CREATE TABLE ${table} (id TEXT)`)
			await expect(database.openStore()).rejects.toThrow('importAccount()')
			expect(await database.query("SELECT name FROM sqlite_master WHERE type = 'table'")).toEqual([{ name: table }])
		})

		it('when only the table of an upgrade is there', async () => {
			await run(
				'CREATE TABLE whatsmeow_nct_salt (our_jid TEXT PRIMARY KEY, salt BLOB)'.replace(
					'BLOB',
					isPostgres() ? 'bytea' : 'BLOB'
				)
			)
			const before = await readSchema()
			await expect(database.openStore()).rejects.toThrow('no whatsmeow schema version')
			expect(await readSchema()).toEqual(before)
		})

		it('when a later Baileys has changed its own', async () => {
			await open()
			await run('UPDATE baileys_sql_version SET version = 2')
			await expect(database.openStore()).rejects.toThrow('from another version of Baileys')
			await run('DROP TABLE baileys_sql_version')
			await expect(database.openStore()).rejects.toThrow('from another version of Baileys')
		})

		it('when a backup brought back only some of its own', async () => {
			await open()
			await run('DROP TABLE baileys_sql_keys')
			await expect(database.openStore()).rejects.toThrow('lacks baileys_sql_keys.our_jid')
		})
	})

	it('of a file that exists keep the journal mode it has', async () => {
		if (isPostgres()) return
		const journalMode = async () => (await database.query('PRAGMA journal_mode'))[0]!.journal_mode
		await run('CREATE TABLE of_the_app (id TEXT)')
		await open()
		expect(await journalMode()).toBe('delete')
		const other = await makeDatabase()
		await (await other.openStore()).close()
		expect((await other.query('PRAGMA journal_mode'))[0]!.journal_mode).toBe('wal')
		await other.drop()
	})
})

const versionIs = (version: number, compat = 8) =>
	`UPDATE whatsmeow_version SET version = ${version}, compat = ${compat}`
