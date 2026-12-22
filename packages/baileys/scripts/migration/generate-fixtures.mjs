#!/usr/bin/env node
// Generates the auth-state fixtures for the migration matrix.
//
// For one installed Baileys release it builds the state of two synthetic
// parties (Alice and Bob) using only that release's own API, then writes it
// with that release's `useMultiFileAuthState` into
// src/__tests__/fixtures/migration/<version>/{alice,bob}/ plus a manifest.json
// that lists the pending ciphertexts the other side must decrypt after the
// upgrade. Nothing touches the network.
//
// Usage:
//   node scripts/migration/generate-fixtures.mjs --scratch <dir> [--versions 6.7.24,7.0.2]
//   node scripts/migration/generate-fixtures.mjs --package <dir/node_modules/baileys>
// Options:
//   --out <dir>       fixtures root (default: src/__tests__/fixtures/migration)
//   --work-dir <dir>  where the post-generation self check copies the fixture (default: os tmpdir)
//   --no-self-check   skip re-opening the fixture with the same release and decrypting it
import { randomBytes } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { loadBaileys } from './shared/baileys-adapter.mjs'
import {
	addressJid,
	APP_STATE_KEY_ID_BYTES,
	APP_STATE_NAME,
	CREDS_PROBE_FIELD,
	GROUP_JID,
	lidJid,
	makeCredsProbe,
	PARTIES,
	pnJid
} from './shared/scenario.mjs'
import { ALL_VERSIONS, packageDirFor } from './versions.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const DEFAULT_OUT = resolve(here, '../../src/__tests__/fixtures/migration')
export const MANIFEST_FORMAT = 1

const expectEqual = (actual, expected, what) => {
	if (actual !== expected) {
		throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
	}
}

const libsignalInfo = async packageDir => {
	try {
		const require = createRequire(join(packageDir, 'package.json'))
		const pkgPath = require.resolve('libsignal/package.json')
		const { version } = JSON.parse(await readFile(pkgPath, 'utf-8'))
		let resolved
		try {
			const lock = JSON.parse(await readFile(resolve(packageDir, '../../package-lock.json'), 'utf-8'))
			resolved = lock.packages?.['node_modules/libsignal']?.resolved
		} catch {
			// no lockfile next to the install; the version alone will do
		}

		return { version, resolved }
	} catch {
		return { version: 'unknown' }
	}
}

/** Build both parties' state with release `lib` into `dir`. Returns the manifest. */
export const generateFixture = async (lib, dir, { groupOutOfOrder = true } = {}) => {
	await rm(dir, { recursive: true, force: true })
	await mkdir(dir, { recursive: true })

	const addressing = lib.hasLid ? 'lid' : 'pn'
	const A = addressJid(PARTIES.alice, addressing)
	const B = addressJid(PARTIES.bob, addressing)
	const bare = party => (addressing === 'lid' ? lidJid(party, false) : pnJid(party, false))

	const alice = await lib.openParty(join(dir, 'alice'), { record: true })
	const bob = await lib.openParty(join(dir, 'bob'), { record: true })
	const parties = { alice, bob }

	for (const [name, party] of Object.entries(parties)) {
		const p = PARTIES[name]
		party.creds.me = {
			id: pnJid(p),
			name: name === 'alice' ? 'Alice' : 'Bob',
			...(lib.hasLid ? { lid: lidJid(p) } : {})
		}
		party.creds.registered = true
		party.creds.platform = 'synthetic'
		party.creds[CREDS_PROBE_FIELD] = makeCredsProbe()
	}

	const alicePreKeys = await lib.generatePreKeys(alice, 3)
	const bobPreKeys = await lib.generatePreKeys(bob, 3)

	if (lib.hasLid) {
		const pairs = Object.values(PARTIES).map(p => ({ lid: lidJid(p, false), pn: pnJid(p, false) }))
		await lib.storeLidMappings(alice.repository, pairs)
		await lib.storeLidMappings(bob.repository, pairs)
	}

	const pending = []
	const limitations = []
	if (!groupOutOfOrder) {
		limitations.push({
			feature: 'group-out-of-order',
			reason:
				'this release cannot decrypt an older group message after a newer one, so the fixture has no skipped sender message key'
		})
	}

	const dm = async (from, to, fromJid, toJid, text, { deliver = true, id } = {}) => {
		const enc = await lib.encrypt(parties[from], toJid, text)
		if (deliver) {
			expectEqual(await lib.decrypt(parties[to], fromJid, enc.type, enc.ciphertext), text, `decrypt ${text}`)
		}

		return { ...enc, text, id, from, to, fromJid }
	}

	const toPending = msg => ({
		id: msg.id,
		kind: 'dm',
		sender: msg.from,
		receiver: msg.to,
		jid: msg.fromJid,
		type: msg.type,
		ciphertext: msg.ciphertext.toString('base64'),
		plaintext: msg.text
	})

	// 1:1: Alice fetches Bob's bundle and opens the session with a pkmsg.
	await lib.injectSessionFromBundle(alice.repository, B, bob.creds, bobPreKeys[0])
	const first = await dm('alice', 'bob', A, B, 'alice->bob #1 (pkmsg)')
	expectEqual(first.type, 'pkmsg', 'first message type')
	await dm('bob', 'alice', B, A, 'bob->alice #1')
	await dm('bob', 'alice', B, A, 'bob->alice #2')
	// Bob receives #4 before #2 and never sees #3: #3 stays as a skipped message key.
	const a2 = await dm('alice', 'bob', A, B, 'alice->bob #2', { deliver: false })
	const a3 = await dm('alice', 'bob', A, B, 'alice->bob #3 (skipped)', { deliver: false, id: 'dm-alice-bob-skipped' })
	const a4 = await dm('alice', 'bob', A, B, 'alice->bob #4', { deliver: false })
	expectEqual(await lib.decrypt(bob, A, a4.type, a4.ciphertext), a4.text, 'out-of-order #4')
	expectEqual(await lib.decrypt(bob, A, a2.type, a2.ciphertext), a2.text, 'out-of-order #2')
	await dm('bob', 'alice', B, A, 'bob->alice #3')
	const a5 = await dm('alice', 'bob', A, B, 'alice->bob #5 (pending)', { deliver: false, id: 'dm-alice-bob-pending' })
	const b4 = await dm('bob', 'alice', B, A, 'bob->alice #4 (pending)', { deliver: false, id: 'dm-bob-alice-pending' })
	pending.push(toPending(a3), toPending(a5), toPending(b4))

	// Group: both sides send with their own sender key.
	const groupSend = async (from, to, fromJid, text, { deliver = true, distribute = false, id } = {}) => {
		const { ciphertext, skdm } = await lib.encryptGroup(parties[from], GROUP_JID, fromJid, text)
		if (distribute) await lib.processSkdm(parties[to], GROUP_JID, fromJid, skdm)
		if (deliver) {
			expectEqual(await lib.decryptGroup(parties[to], GROUP_JID, fromJid, ciphertext), text, `group ${text}`)
		}

		return { kind: 'group', id, sender: from, receiver: to, group: GROUP_JID, authorJid: fromJid, ciphertext, text }
	}

	const groupPending = msg => ({
		id: msg.id,
		kind: 'group',
		sender: msg.sender,
		receiver: msg.receiver,
		group: msg.group,
		authorJid: msg.authorJid,
		ciphertext: msg.ciphertext.toString('base64'),
		plaintext: msg.text
	})

	await groupSend('alice', 'bob', A, 'group alice #1', { distribute: true })
	if (groupOutOfOrder) {
		// Bob receives #4 before #2 and never sees #3, leaving a skipped sender message key.
		const g2 = await groupSend('alice', 'bob', A, 'group alice #2', { deliver: false })
		const g3 = await groupSend('alice', 'bob', A, 'group alice #3 (skipped)', {
			deliver: false,
			id: 'group-alice-skipped'
		})
		const g4 = await groupSend('alice', 'bob', A, 'group alice #4', { deliver: false })
		expectEqual(await lib.decryptGroup(bob, GROUP_JID, A, g4.ciphertext), g4.text, 'group out-of-order #4')
		try {
			expectEqual(await lib.decryptGroup(bob, GROUP_JID, A, g2.ciphertext), g2.text, 'group out-of-order #2')
		} catch (err) {
			throw Object.assign(new Error(`group out-of-order decrypt failed: ${err?.message}`), {
				groupOutOfOrderFailure: true,
				cause: err
			})
		}

		pending.push(groupPending(g3))
	} else {
		await groupSend('alice', 'bob', A, 'group alice #2')
		await groupSend('alice', 'bob', A, 'group alice #3')
	}

	const g5 = await groupSend('alice', 'bob', A, 'group alice #5 (pending)', {
		deliver: false,
		id: 'group-alice-pending'
	})
	await groupSend('bob', 'alice', B, 'group bob #1', { distribute: true })
	const gb2 = await groupSend('bob', 'alice', B, 'group bob #2 (pending)', { deliver: false, id: 'group-bob-pending' })
	pending.push(groupPending(g5), groupPending(gb2))

	// What the socket records after distributing a sender key to a device.
	await alice.keys.set({ 'sender-key-memory': { [GROUP_JID]: { [B]: true } } })
	await bob.keys.set({ 'sender-key-memory': { [GROUP_JID]: { [A]: true } } })

	if (lib.hasKeyType('device-list')) {
		for (const [name, party] of Object.entries(parties)) {
			const peer = PARTIES[name === 'alice' ? 'bob' : 'alice']
			const user = addressing === 'lid' ? peer.lidUser : peer.pnUser
			await party.keys.set({ 'device-list': { [user]: ['0', String(peer.device)] } })
		}
	}

	if (lib.hasKeyType('tctoken')) {
		for (const [name, party] of Object.entries(parties)) {
			const storageJid = bare(PARTIES[name === 'alice' ? 'bob' : 'alice'])
			const entry = { token: randomBytes(16), timestamp: '1764547200' }
			let index = {}
			// From 7.0.0-rc10 the socket also keeps a `__index` record; the helper that
			// writes it lives in lib/Utils/tc-token-utils.js and is not re-exported.
			const tcTokenUtils = await lib.importLib('Utils/tc-token-utils.js')
			if (tcTokenUtils?.buildMergedTcTokenIndexWrite) {
				entry.senderTimestamp = 1764547200
				index = await tcTokenUtils.buildMergedTcTokenIndexWrite(party.keys, [storageJid])
			}

			await party.keys.set({ tctoken: { [storageJid]: entry, ...index } })
		}
	}

	// App state: one patch applied (stored version), one more patch pending.
	const { proto } = lib
	const appState = {}
	for (const [name, party] of Object.entries(parties)) {
		const keyId = Buffer.from(APP_STATE_KEY_ID_BYTES[name]).toString('base64')
		// Some release candidates were built with a static proto module that has no fromObject.
		const { AppStateSyncKeyData } = proto.Message
		const keyData = (AppStateSyncKeyData.fromObject ?? AppStateSyncKeyData.create).call(AppStateSyncKeyData, {
			keyData: randomBytes(32),
			fingerprint: { rawId: 1, currentIndex: 0, deviceIndexes: [0] },
			timestamp: 1764547200000
		})
		await party.keys.set({ 'app-state-sync-key': { [keyId]: keyData } })
		party.creds.myAppStateKeyId = keyId
		const getKey = async id => (await party.keys.get('app-state-sync-key', [id]))[id]
		const peerJid = bare(PARTIES[name === 'alice' ? 'bob' : 'alice'])
		const applied = await lib.api.encodeSyncdPatch(
			{
				type: APP_STATE_NAME,
				index: ['mute', peerJid],
				syncAction: { timestamp: 1764547200000, muteAction: { muted: true, muteEndTimestamp: 1893456000 } },
				apiVersion: 2,
				operation: proto.SyncdMutation.SyncdOperation.SET
			},
			keyId,
			lib.api.newLTHashState(),
			getKey
		)
		await party.keys.set({ 'app-state-sync-version': { [APP_STATE_NAME]: applied.state } })
		const next = await lib.api.encodeSyncdPatch(
			{
				type: APP_STATE_NAME,
				index: ['pin_v1', peerJid],
				syncAction: { timestamp: 1764547260000, pinAction: { pinned: true } },
				apiVersion: 5,
				operation: proto.SyncdMutation.SyncdOperation.SET
			},
			keyId,
			applied.state,
			getKey
		)
		const patch = proto.SyncdPatch.encode({ ...next.patch, version: { version: next.state.version } }).finish()
		appState[name] = {
			name: APP_STATE_NAME,
			keyId,
			storedVersion: applied.state.version,
			pendingPatch: Buffer.from(patch).toString('base64'),
			expectedVersion: next.state.version,
			expectedHash: Buffer.from(next.state.hash).toString('base64'),
			expectedIndex: JSON.stringify(['pin_v1', peerJid])
		}
	}

	await alice.saveCreds()
	await bob.saveCreds()

	const keyIds = {}
	for (const [name, party] of Object.entries(parties)) {
		keyIds[name] = Object.fromEntries(
			Object.entries(party.recordedIds)
				.filter(([, ids]) => ids.size)
				.map(([type, ids]) => [type, [...ids].sort()])
		)
	}

	return {
		format: MANIFEST_FORMAT,
		version: lib.version,
		generatedWith: { node: process.version, libsignal: await libsignalInfo(lib.packageDir) },
		stores: ['multi-file', ...(lib.hasSqlite ? ['sqlite'] : [])],
		keyTypes: lib.keyTypes,
		addressing,
		parties: Object.fromEntries(
			Object.entries(PARTIES).map(([name, p]) => [
				name,
				{
					dir: name,
					jid: addressJid(p, addressing),
					pnJid: pnJid(p),
					// For pn fixtures this is the LID the party is given after the upgrade.
					lidJid: lidJid(p),
					preKeyIds: (name === 'alice' ? alicePreKeys : bobPreKeys).map(k => k.keyId)
				}
			])
		),
		group: GROUP_JID,
		limitations,
		credsProbeField: CREDS_PROBE_FIELD,
		keyIds,
		pending,
		appState
	}
}

/** Re-open a copy of the fixture with the same release and decrypt everything pending. */
export const selfCheck = async (lib, fixtureDir, workRoot) => {
	const work = await mkdtemp(join(workRoot, `selfcheck-${lib.version}-`))
	try {
		await cp(fixtureDir, work, { recursive: true })
		const manifest = JSON.parse(await readFile(join(work, 'manifest.json'), 'utf-8'))
		const parties = {
			alice: await lib.openParty(join(work, 'alice')),
			bob: await lib.openParty(join(work, 'bob'))
		}
		for (const msg of manifest.pending) {
			const party = parties[msg.receiver]
			const ciphertext = Buffer.from(msg.ciphertext, 'base64')
			const text =
				msg.kind === 'dm'
					? await lib.decrypt(party, msg.jid, msg.type, ciphertext)
					: await lib.decryptGroup(party, msg.group, msg.authorJid, ciphertext)
			expectEqual(text, msg.plaintext, `self check ${msg.id}`)
		}
	} finally {
		await rm(work, { recursive: true, force: true })
	}
}

const main = async () => {
	const { values } = parseArgs({
		options: {
			scratch: { type: 'string' },
			package: { type: 'string' },
			versions: { type: 'string' },
			out: { type: 'string', default: DEFAULT_OUT },
			'work-dir': { type: 'string', default: tmpdir() },
			'no-self-check': { type: 'boolean', default: false }
		}
	})

	let targets
	if (values.package) {
		targets = [{ packageDir: resolve(values.package) }]
	} else if (values.scratch) {
		const versions = values.versions ? values.versions.split(',') : ALL_VERSIONS
		targets = versions.map(v => ({ expected: v, packageDir: packageDirFor(resolve(values.scratch), v) }))
	} else {
		console.error('pass --scratch <dir> or --package <dir>')
		process.exit(2)
	}

	await mkdir(values['work-dir'], { recursive: true })
	const results = []
	for (const target of targets) {
		const label = target.expected || target.packageDir
		try {
			const lib = await loadBaileys(target.packageDir)
			if (target.expected && lib.version !== target.expected) {
				throw new Error(`expected ${target.expected} at ${target.packageDir}, found ${lib.version}`)
			}

			const dir = join(values.out, lib.version)
			let manifest
			try {
				manifest = await generateFixture(lib, dir)
			} catch (err) {
				if (!err?.groupOutOfOrderFailure) throw err
				console.log(`note ${lib.version}: ${err.message}; regenerating without group out-of-order`)
				manifest = await generateFixture(lib, dir, { groupOutOfOrder: false })
				manifest.limitations[0].error = String(err.cause?.message || err.message)
			}

			await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest, null, '\t') + '\n')
			if (!values['no-self-check']) await selfCheck(lib, dir, values['work-dir'])
			results.push({ version: lib.version, ok: true })
			console.log(`ok   ${lib.version} (${manifest.addressing}, ${manifest.keyTypes.length} key types)`)
		} catch (err) {
			results.push({ version: label, ok: false, error: err })
			console.log(`FAIL ${label}: ${err?.stack || err}`)
		}
	}

	const failed = results.filter(r => !r.ok)
	console.log(`\n${results.length - failed.length}/${results.length} fixtures generated`)
	// The libraries under test keep timers and caches alive; don't wait on them.
	process.exit(failed.length ? 1 : 0)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	await main()
}
