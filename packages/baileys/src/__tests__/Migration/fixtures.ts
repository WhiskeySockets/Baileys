import { existsSync, readdirSync, readFileSync } from 'fs'
import { cp, mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import type { AuthenticationState, SignalDataTypeMap, SignalKeyStoreWithRecordTransaction } from '../../Types'
import { addTransactionCapability } from '../../Utils/auth-utils'
import type { ILogger } from '../../Utils/logger'
import { migrateAuthState, type MigrateAuthStateResult } from '../../Utils/migrate-auth-state'
import { useMultiFileAuthState } from '../../Utils/use-multi-file-auth-state'
import { useSqliteAuthState } from '../../Utils/use-sqlite-auth-state'
import type { SignalRepositoryImplementation } from './signal-repositories'

export const FIXTURES_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../fixtures/migration')

export type PartyName = 'alice' | 'bob'

export type PendingMessage =
	| {
			id: string
			kind: 'dm'
			sender: PartyName
			receiver: PartyName
			jid: string
			type: 'pkmsg' | 'msg'
			ciphertext: string
			plaintext: string
	  }
	| {
			id: string
			kind: 'group'
			sender: PartyName
			receiver: PartyName
			group: string
			authorJid: string
			ciphertext: string
			plaintext: string
	  }

export type PendingAppStatePatch = {
	name: 'regular_high'
	keyId: string
	storedVersion: number
	pendingPatch: string
	expectedVersion: number
	expectedHash: string
	expectedIndex: string
}

/** Shape written by scripts/migration/generate-fixtures.mjs. */
export type FixtureManifest = {
	format: number
	version: string
	generatedWith: { node: string; libsignal: { version: string; resolved?: string } }
	stores: Array<'multi-file' | 'sqlite'>
	keyTypes: Array<keyof SignalDataTypeMap>
	addressing: 'pn' | 'lid'
	parties: Record<PartyName, { dir: string; jid: string; pnJid: string; lidJid: string; preKeyIds: number[] }>
	group: string
	limitations: Array<{ feature: string; reason: string; error?: string }>
	credsProbeField: string
	keyIds: Record<PartyName, Partial<Record<keyof SignalDataTypeMap, string[]>>>
	pending: PendingMessage[]
	appState: Record<PartyName, PendingAppStatePatch>
}

export const loadManifests = (): FixtureManifest[] => {
	if (!existsSync(FIXTURES_ROOT)) return []
	return readdirSync(FIXTURES_ROOT, { withFileTypes: true })
		.filter(entry => entry.isDirectory() && existsSync(join(FIXTURES_ROOT, entry.name, 'manifest.json')))
		.map(
			entry => JSON.parse(readFileSync(join(FIXTURES_ROOT, entry.name, 'manifest.json'), 'utf-8')) as FixtureManifest
		)
}

export const readRawJson = (path: string): unknown => JSON.parse(readFileSync(path, 'utf-8'))

/**
 * How the current build opens a migrated state:
 *  - `multi-file`: `useMultiFileAuthState` straight on the old folder (an in-place upgrade);
 *  - `sqlite`: `migrateAuthState` from that folder into a fresh `useSqliteAuthState` database.
 */
export type StoreKind = 'multi-file' | 'sqlite'

export type OpenedParty = {
	name: PartyName
	dir: string
	state: AuthenticationState
	keys: SignalKeyStoreWithRecordTransaction
	repository: ReturnType<SignalRepositoryImplementation['make']>
	saveCreds: () => Promise<void>
	migration?: MigrateAuthStateResult
	close: () => void
}

export type OpenedFixture = {
	workDir: string
	parties: Record<PartyName, OpenedParty>
	dispose: () => Promise<void>
}

/** Copy the fixture somewhere writable, then open both parties with the current build. */
export const openFixture = async (
	manifest: FixtureManifest,
	store: StoreKind,
	impl: SignalRepositoryImplementation,
	logger: ILogger
): Promise<OpenedFixture> => {
	const workDir = await mkdtemp(join(tmpdir(), `baileys-migration-${manifest.version}-`))
	await cp(join(FIXTURES_ROOT, manifest.version), workDir, { recursive: true })

	const open = async (name: PartyName): Promise<OpenedParty> => {
		const dir = join(workDir, manifest.parties[name].dir)
		const multiFile = await useMultiFileAuthState(dir)
		let state: AuthenticationState = multiFile.state
		let saveCreds = multiFile.saveCreds
		let close = () => {}

		let migration: MigrateAuthStateResult | undefined
		if (store === 'sqlite') {
			const sqlite = await useSqliteAuthState({ dbPath: join(workDir, `${name}.db`) })
			migration = await migrateAuthState({ from: multiFile.state, to: sqlite.state, logger })
			await sqlite.saveCreds()
			state = sqlite.state
			saveCreds = sqlite.saveCreds
			close = sqlite.close
		}

		const keys = addTransactionCapability(state.keys, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
		const repository = impl.make({ creds: state.creds, keys }, logger, async () => [])
		return { name, dir, state, keys, repository, saveCreds, migration, close }
	}

	const parties = { alice: await open('alice'), bob: await open('bob') }
	return {
		workDir,
		parties,
		dispose: async () => {
			for (const party of Object.values(parties)) {
				party.repository.close?.()
				party.close()
			}

			await rm(workDir, { recursive: true, force: true })
		}
	}
}

export const collectIds = async (state: AuthenticationState, type: keyof SignalDataTypeMap): Promise<string[]> => {
	const ids: string[] = []
	for await (const id of state.keys.listIds!(type)) ids.push(id)
	return ids.sort()
}
