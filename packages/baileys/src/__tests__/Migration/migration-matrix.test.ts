/**
 * Auth-state migration matrix.
 *
 * Every directory under `src/__tests__/fixtures/migration/` is the state of two
 * synthetic parties written by a published Baileys release (see
 * `scripts/migration/generate-fixtures.mjs`). For each of them, and for every
 * Signal repository implementation in `signal-repositories.ts`, this opens the
 * state with the current build (in place with `useMultiFileAuthState`, and
 * after `migrateAuthState` into `useSqliteAuthState`) and checks that nothing a
 * user needs to stay logged in and keep chatting was lost.
 */
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals'
import { join } from 'path'
import P from 'pino'
import { proto } from '../../../WAProto/index.js'
import type { SignalDataTypeMap } from '../../Types'
import { decodePatches, ensureLTHashStateVersion } from '../../Utils/chat-utils'
import { getDecryptionJid } from '../../Utils/decode-wa-message'
import { BufferJSON } from '../../Utils/generics'
import { readTcTokenIndex } from '../../Utils/tc-token-utils'
import { useSqliteAuthState } from '../../Utils/use-sqlite-auth-state'
import { jidDecode, jidNormalizedUser } from '../../WABinary'
import {
	collectIds,
	type FixtureManifest,
	FIXTURES_ROOT,
	loadManifests,
	type OpenedFixture,
	openFixture,
	type PartyName,
	readRawJson,
	type StoreKind
} from './fixtures'
import { KNOWN_ISSUES, type KnownIssueContext } from './known-issues'
import { selectedSignalRepositories } from './signal-repositories'

const logger = P({ level: 'silent' })
const manifests = loadManifests()
const STORES: StoreKind[] = ['multi-file', 'sqlite']
const ALL_KEY_TYPES: Array<keyof SignalDataTypeMap> = [
	'pre-key',
	'session',
	'sender-key',
	'sender-key-memory',
	'app-state-sync-key',
	'app-state-sync-version',
	'lid-mapping',
	'device-list',
	'tctoken',
	'identity-key'
]

const peerOf = (name: PartyName): PartyName => (name === 'alice' ? 'bob' : 'alice')

/**
 * `it`, unless the case is listed in known-issues.ts for this context: then
 * `it.failing`, so the gate stays green while the bug is open and turns red
 * (asking for the entry to be removed) once it is fixed.
 */
const check = (ctx: KnownIssueContext, checkName: string, name: string, fn: () => Promise<void>) => {
	const issue = KNOWN_ISSUES.find(i => i.checks.includes(checkName) && i.applies(ctx))
	if (issue) {
		it.failing(`${name} [known issue: ${issue.id}]`, fn)
	} else {
		it(name, fn)
	}
}

describe('auth-state migration matrix', () => {
	it('has fixtures to check', () => {
		expect(manifests.length).toBeGreaterThan(0)
	})

	for (const impl of selectedSignalRepositories()) {
		for (const manifest of manifests) {
			for (const store of STORES) {
				describe(`${manifest.version} -> current [${store}, ${impl.name}]`, () => {
					defineMatrixCase(manifest, store, impl.name, () => openFixture(manifest, store, impl, logger))
				})
			}
		}
	}
})

function defineMatrixCase(
	manifest: FixtureManifest,
	store: StoreKind,
	repository: string,
	open: () => Promise<OpenedFixture>
) {
	const ctx: KnownIssueContext = { manifest, store, repository }
	let fx: OpenedFixture

	beforeAll(async () => {
		fx = await open()
	})

	afterAll(async () => {
		await fx?.dispose()
	})

	const jidOf = (name: PartyName) => manifest.parties[name].jid

	const exchange = async (from: PartyName, to: PartyName, text: string, toJid = jidOf(to), fromJid = jidOf(from)) => {
		const sender = fx.parties[from].repository
		const receiver = fx.parties[to].repository
		const { type, ciphertext } = await sender.encryptMessage({ jid: toJid, data: Buffer.from(text) })
		// A pkmsg here would mean the old session was not found and a new one was started.
		expect(type).toBe('msg')
		const plaintext = await receiver.decryptMessage({ jid: fromJid, type, ciphertext })
		expect(Buffer.from(plaintext).toString()).toBe(text)
	}

	it('opens both parties', () => {
		for (const name of ['alice', 'bob'] as const) {
			const party = fx.parties[name]
			const original = readRawJson(join(FIXTURES_ROOT, manifest.version, manifest.parties[name].dir, 'creds.json')) as {
				registrationId: number
			}
			expect(party.state.creds.registrationId).toBe(original.registrationId)
			expect(Buffer.isBuffer(party.state.creds.signedIdentityKey.private)).toBe(true)
			if (store === 'sqlite') {
				expect({ party: name, warnings: party.migration?.warnings, verified: party.migration?.verified }).toEqual({
					party: name,
					warnings: [],
					verified: true
				})
			}
		}
	})

	check(ctx, 'creds-roundtrip', 'round-trips creds with every field preserved, including unknown ones', async () => {
		for (const name of ['alice', 'bob'] as const) {
			const party = fx.parties[name]
			const original = readRawJson(join(FIXTURES_ROOT, manifest.version, manifest.parties[name].dir, 'creds.json'))
			await party.saveCreds()
			let written: unknown
			if (store === 'multi-file') {
				written = readRawJson(join(party.dir, 'creds.json'))
			} else {
				const reopened = await useSqliteAuthState({ dbPath: join(fx.workDir, `${name}.db`) })
				written = JSON.parse(JSON.stringify(reopened.state.creds, BufferJSON.replacer))
				reopened.close()
			}

			expect(written).toEqual(original)
			const probe = (party.state.creds as unknown as Record<string, { bytes: Buffer }>)[manifest.credsProbeField]
			expect(Buffer.isBuffer(probe?.bytes)).toBe(true)
			expect(probe?.bytes.toString()).toBe('migration-probe-bytes')
		}
	})

	for (const type of ALL_KEY_TYPES) {
		check(ctx, `list:${type}`, `enumerates exactly the ${type} records the old release wrote`, async () => {
			for (const name of ['alice', 'bob'] as const) {
				expect({ party: name, ids: await collectIds(fx.parties[name].state, type) }).toEqual({
					party: name,
					ids: manifest.keyIds[name][type] ?? []
				})
			}
		})
	}

	for (const msg of manifest.pending) {
		check(ctx, `pending:${msg.id}`, `decrypts pending ${msg.kind} message ${msg.id}`, async () => {
			const receiver = fx.parties[msg.receiver].repository
			const ciphertext = Buffer.from(msg.ciphertext, 'base64')
			const plaintext =
				msg.kind === 'dm'
					? await receiver.decryptMessage({ jid: msg.jid, type: msg.type, ciphertext })
					: await receiver.decryptGroupMessage({ group: msg.group, authorJid: msg.authorJid, msg: ciphertext })
			expect(Buffer.from(plaintext).toString()).toBe(msg.plaintext)
		})
	}

	check(ctx, 'dm-continuity', 'continues the 1:1 conversation in both directions', async () => {
		for (let round = 1; round <= 3; round++) {
			await exchange('alice', 'bob', `after upgrade alice->bob round ${round}`)
			await exchange('bob', 'alice', `after upgrade bob->alice round ${round}`)
		}
	})

	check(ctx, 'group-continuity', 'continues the group in both directions with the stored sender keys', async () => {
		for (const from of ['alice', 'bob'] as const) {
			const meId = jidOf(from)
			const sender = fx.parties[from].repository
			const receiver = fx.parties[peerOf(from)].repository
			expect(await sender.hasSenderKey({ group: manifest.group, meId })).toBe(true)
			for (let i = 1; i <= 2; i++) {
				const text = `after upgrade group ${from} #${i}`
				const { ciphertext } = await sender.encryptGroupMessage({
					group: manifest.group,
					meId,
					data: Buffer.from(text)
				})
				// No sender key distribution message is processed: the receiver must still hold the chain.
				const plaintext = await receiver.decryptGroupMessage({
					group: manifest.group,
					authorJid: meId,
					msg: ciphertext
				})
				expect(Buffer.from(plaintext).toString()).toBe(text)
			}
		}
	})

	check(ctx, 'app-state', 'verifies a pending app-state patch with the stored sync key and LTHash', async () => {
		for (const name of ['alice', 'bob'] as const) {
			const { state } = fx.parties[name]
			const pending = manifest.appState[name]
			expect(state.creds.myAppStateKeyId).toBe(pending.keyId)
			const { [pending.name]: stored } = await state.keys.get('app-state-sync-version', [pending.name])
			expect(stored).toBeDefined()
			const initial = ensureLTHashStateVersion(stored!)
			expect(initial.version).toBe(pending.storedVersion)
			const getKey = async (keyId: string) => (await state.keys.get('app-state-sync-key', [keyId]))[keyId]
			const patch = proto.SyncdPatch.decode(Buffer.from(pending.pendingPatch, 'base64'))
			const { state: next, mutationMap } = await decodePatches(
				pending.name,
				[patch],
				initial,
				getKey,
				{},
				undefined,
				logger,
				true
			)
			expect(next.version).toBe(pending.expectedVersion)
			expect(Buffer.from(next.hash).toString('base64')).toBe(pending.expectedHash)
			expect(Object.keys(mutationMap)).toEqual([pending.expectedIndex])
		}
	})

	if (manifest.addressing === 'lid') {
		check(ctx, 'lid-mapping', 'resolves phone numbers to the stored LID sessions', async () => {
			for (const name of ['alice', 'bob'] as const) {
				const peer = manifest.parties[peerOf(name)]
				const { lidMapping } = fx.parties[name].repository
				expect(await lidMapping.getLIDForPN(peer.pnJid)).toBe(peer.lidJid)
				expect(await lidMapping.getPNForLID(peer.lidJid)).toBe(peer.pnJid)
			}

			// Sending to the phone number must land on the existing LID session.
			await exchange('alice', 'bob', 'addressed by phone number', manifest.parties.bob.pnJid)
		})
	}

	if (manifest.keyTypes.includes('device-list') || manifest.keyTypes.includes('tctoken')) {
		check(ctx, 'aux-records', 'keeps device-list and tctoken records readable', async () => {
			for (const name of ['alice', 'bob'] as const) {
				const { keys } = fx.parties[name]
				const peer = manifest.parties[peerOf(name)]
				const peerUser = jidDecode(peer.jid)!.user
				if (manifest.keyTypes.includes('device-list')) {
					const { [peerUser]: devices } = await keys.get('device-list', [peerUser])
					expect(devices).toEqual(['0', String(jidDecode(peer.jid)!.device)])
				}

				if (manifest.keyTypes.includes('tctoken')) {
					const storageJid = jidNormalizedUser(peer.jid)
					const { [storageJid]: token } = await keys.get('tctoken', [storageJid])
					expect(Buffer.isBuffer(token?.token)).toBe(true)
					expect(token?.token.length).toBe(16)
					if (manifest.keyIds[name].tctoken?.includes('__index')) {
						expect(await readTcTokenIndex(keys)).toEqual([storageJid])
					}
				}
			}
		})
	}

	if (manifest.addressing === 'pn') {
		check(ctx, 'pn-to-lid', 'keeps phone-number sessions working once the peer LID becomes known', async () => {
			// What messages-recv does when a 6.x user's contact first shows up with a LID:
			// store the mapping, then migrate the phone-number session to it.
			const alice = fx.parties.alice
			const bob = manifest.parties.bob
			await alice.repository.lidMapping.storeLIDPNMappings([
				{ lid: jidNormalizedUser(bob.lidJid), pn: jidNormalizedUser(bob.pnJid) }
			])
			await alice.repository.migrateSession(jidNormalizedUser(bob.pnJid), jidNormalizedUser(bob.lidJid))

			// Bob has not migrated and still encrypts on the old session.
			const text = 'bob->alice after alice learned the LID'
			const { type, ciphertext } = await fx.parties.bob.repository.encryptMessage({
				jid: manifest.parties.alice.pnJid,
				data: Buffer.from(text)
			})
			const decryptionJid = await getDecryptionJid(bob.pnJid, alice.repository)
			const plaintext = await alice.repository.decryptMessage({ jid: decryptionJid, type, ciphertext })
			expect(Buffer.from(plaintext).toString()).toBe(text)
		})
	}
}
