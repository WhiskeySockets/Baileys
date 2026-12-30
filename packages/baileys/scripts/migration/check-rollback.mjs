#!/usr/bin/env node
// Rollback check: after the current build has used and rewritten a 7.x
// fixture, the release that wrote it must still load the state, decrypt what
// the current build sent, and keep the conversation going.
//
// Needs the old releases installed (install-versions.mjs) and the current
// package built (`corepack pnpm build`), since it runs both side by side.
//
// Usage:
//   node scripts/migration/check-rollback.mjs --scratch <dir> [--versions 7.0.1,7.0.2]
// Options:
//   --current <dir>             current package dir (default: packages/baileys)
//   --fixtures <dir>            fixtures root (default: src/__tests__/fixtures/migration)
//   --work-dir <dir>            where fixture copies are written (default: os tmpdir)
//   --signal-repository <file>  module whose `makeLibSignalRepository` replaces the
//                               current build's default Signal repository
//   --json <file>               also write the results as JSON
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { loadBaileys } from './shared/baileys-adapter.mjs'
import { packageDirFor, ROLLBACK_VERSIONS } from './versions.mjs'

const here = dirname(fileURLToPath(import.meta.url))

const expectEqual = (actual, expected, what) => {
	if (actual !== expected) {
		throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
	}
}

const step = async (label, fn) => {
	try {
		return await fn()
	} catch (err) {
		throw Object.assign(new Error(`${label}: ${err?.message || err}`), { cause: err })
	}
}

const openBoth = async (lib, dir, manifest) => ({
	alice: await lib.openParty(join(dir, manifest.parties.alice.dir)),
	bob: await lib.openParty(join(dir, manifest.parties.bob.dir))
})

const decryptPending = async (lib, parties, msg) => {
	const party = parties[msg.receiver]
	const ciphertext = Buffer.isBuffer(msg.ciphertext) ? msg.ciphertext : Buffer.from(msg.ciphertext, 'base64')
	const text =
		msg.kind === 'dm'
			? await lib.decrypt(party, msg.jid, msg.type, ciphertext)
			: await lib.decryptGroup(party, msg.group, msg.authorJid, ciphertext)
	expectEqual(text, msg.plaintext, msg.id)
}

/** Send one 1:1 message each way and one group message each way, all delivered. */
const converse = async (lib, parties, manifest, tag) => {
	const jid = name => manifest.parties[name].jid
	for (const [from, to] of [
		['alice', 'bob'],
		['bob', 'alice']
	]) {
		const text = `${tag} ${from}->${to}`
		const enc = await lib.encrypt(parties[from], jid(to), text)
		expectEqual(enc.type, 'msg', `${text} type`)
		expectEqual(await lib.decrypt(parties[to], jid(from), enc.type, enc.ciphertext), text, text)
		const groupText = `${tag} group ${from}`
		const { ciphertext } = await lib.encryptGroup(parties[from], manifest.group, jid(from), groupText)
		expectEqual(await lib.decryptGroup(parties[to], manifest.group, jid(from), ciphertext), groupText, groupText)
	}
}

/** Messages the current build sends but leaves for the old build to decrypt. */
const leaveForRollback = async (lib, parties, manifest) => {
	const jid = name => manifest.parties[name].jid
	const out = []
	for (const [from, to] of [
		['alice', 'bob'],
		['bob', 'alice']
	]) {
		const text = `sent by current, read after rollback ${from}->${to}`
		const enc = await lib.encrypt(parties[from], jid(to), text)
		out.push({ id: `dm-${from}-${to}`, kind: 'dm', receiver: to, jid: jid(from), plaintext: text, ...enc })
		const groupText = `group sent by current, read after rollback ${from}`
		const { ciphertext } = await lib.encryptGroup(parties[from], manifest.group, jid(from), groupText)
		out.push({
			id: `group-${from}`,
			kind: 'group',
			receiver: to,
			group: manifest.group,
			authorJid: jid(from),
			plaintext: groupText,
			ciphertext
		})
	}

	return out
}

export const checkRollback = async ({ version, oldPackageDir, current, fixturesRoot, workRoot }) => {
	const manifest = JSON.parse(await readFile(join(fixturesRoot, version, 'manifest.json'), 'utf-8'))
	const work = await mkdtemp(join(workRoot, `rollback-${version}-`))
	try {
		await cp(join(fixturesRoot, version), work, { recursive: true })

		// 1. Upgrade: the current build reads the old state, catches up and writes it back.
		const now = await step('open with current build', () => openBoth(current, work, manifest))
		// Upgrade failures are the jest matrix's job to report; note them here and
		// keep going so the rollback itself is still checked.
		const upgradeIssues = []
		for (const msg of manifest.pending) {
			try {
				await decryptPending(current, now, msg)
			} catch (err) {
				upgradeIssues.push(`current could not decrypt pending ${msg.id}: ${err?.message || err}`)
			}
		}

		await step('current continues the conversation', () => converse(current, now, manifest, 'current'))
		const forOld = await step('current sends messages for after the rollback', () =>
			leaveForRollback(current, now, manifest)
		)
		await now.alice.saveCreds()
		await now.bob.saveCreds()
		now.alice.repository.close?.()
		now.bob.repository.close?.()

		// 2. Roll back: the old release opens what the current build wrote.
		const old = await loadBaileys(oldPackageDir)
		expectEqual(old.version, version, 'old package version')
		const then = await step('open with old release', () => openBoth(old, work, manifest))
		const probe = then.alice.creds[manifest.credsProbeField]
		expectEqual(Buffer.isBuffer(probe?.bytes) && probe.bytes.toString(), 'migration-probe-bytes', 'creds probe field')
		for (const msg of forOld) {
			await step(`old decrypts ${msg.id} from current`, () => decryptPending(old, then, msg))
		}

		await step('old continues the conversation', () => converse(old, then, manifest, 'after rollback'))
		return { version, ok: true, upgradeIssues }
	} finally {
		await rm(work, { recursive: true, force: true })
	}
}

const main = async () => {
	const { values } = parseArgs({
		options: {
			scratch: { type: 'string' },
			versions: { type: 'string' },
			current: { type: 'string', default: resolve(here, '../..') },
			fixtures: { type: 'string', default: resolve(here, '../../src/__tests__/fixtures/migration') },
			'work-dir': { type: 'string', default: tmpdir() },
			'signal-repository': { type: 'string' },
			json: { type: 'string' }
		}
	})
	if (!values.scratch) {
		console.error('pass --scratch <dir> (old releases installed by install-versions.mjs)')
		process.exit(2)
	}

	const overrides = {}
	if (values['signal-repository']) {
		const mod = await import(pathToFileURL(resolve(values['signal-repository'])).href)
		overrides.makeSignalRepository = mod.makeLibSignalRepository
		if (typeof overrides.makeSignalRepository !== 'function') {
			throw new Error(`${values['signal-repository']} does not export makeLibSignalRepository`)
		}
	}

	let current
	try {
		current = await loadBaileys(resolve(values.current), overrides)
	} catch (err) {
		console.error(`could not load the current build from ${values.current}; run \`corepack pnpm build\` first`)
		throw err
	}

	await mkdir(values['work-dir'], { recursive: true })
	const versions = values.versions ? values.versions.split(',') : ROLLBACK_VERSIONS
	const results = []
	for (const version of versions) {
		try {
			results.push(
				await checkRollback({
					version,
					oldPackageDir: packageDirFor(resolve(values.scratch), version),
					current,
					fixturesRoot: resolve(values.fixtures),
					workRoot: values['work-dir']
				})
			)
			const { upgradeIssues } = results.at(-1)
			console.log(`ok   ${version}${upgradeIssues.length ? ` (upgrade notes: ${upgradeIssues.join('; ')})` : ''}`)
		} catch (err) {
			results.push({ version, ok: false, error: String(err?.message || err) })
			console.log(`FAIL ${version}: ${err?.message || err}`)
			if (err?.cause?.stack) console.log(err.cause.stack.split('\n').slice(0, 6).join('\n'))
		}
	}

	if (values.json) await writeFile(values.json, JSON.stringify(results, null, '\t') + '\n')
	const failed = results.filter(r => !r.ok)
	console.log(`\nrollback from ${current.version} (current): ${results.length - failed.length}/${results.length} ok`)
	process.exit(failed.length ? 1 : 0)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	await main()
}
