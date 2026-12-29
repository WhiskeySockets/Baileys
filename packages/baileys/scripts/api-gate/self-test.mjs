#!/usr/bin/env node
// Self-test for the API gate: take the baseline tarball, seed known breaking changes into a
// copy, and assert that check.mjs reports every one of them (and that an untouched copy of the
// baseline passes cleanly).
//
// usage: node scripts/api-gate/self-test.mjs [--work-dir <dir>]

import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const pkgRoot = resolve(scriptDir, '../..')
const { values: args } = parseArgs({ options: { 'work-dir': { type: 'string' } } })
const workDir = resolve(args['work-dir'] ?? join(pkgRoot, 'node_modules/.cache/api-gate'))
const config = JSON.parse(readFileSync(join(scriptDir, 'config.json'), 'utf8'))
const testDir = join(workDir, 'self-test')
const baselineDir = join(workDir, 'baseline', config.baseline.replace(/[^\w.@-]+/g, '_'))

// apply a regex to every .d.ts in a directory (socket types are inlined into several files)
const replaceInDts = (root, dir, re, to) => {
	let hits = 0
	for (const f of readdirSync(join(root, dir)).filter(x => x.endsWith('.d.ts'))) {
		const p = join(root, dir, f)
		const text = readFileSync(p, 'utf8')
		const next = text.replace(re, to)
		if (next !== text) {
			hits++
			writeFileSync(p, next)
		}
	}

	if (!hits) throw new Error(`self-test fixture drifted: ${re} matched nothing in ${dir}`)
}

const replaceIn = (root, file, from, to) => {
	const p = join(root, file)
	const text = readFileSync(p, 'utf8')
	if (!text.includes(from)) throw new Error(`self-test fixture drifted: ${JSON.stringify(from)} not found in ${file}`)
	writeFileSync(p, text.replace(from, to))
}

// Each mutation: what to change in the extracted baseline, and which finding must show up.
// Mutations of the same `run` are applied together and checked with one gate run; package-level
// ones get their own run because an "exports" map would mask the deep-import checks.
const MUTATIONS = [
	{
		name: 'published file removed',
		run: 'package',
		apply: r => rmSync(join(r, 'lib/Utils/lt-hash.d.ts')),
		expect: { check: 'tarball', kind: 'file-removed', id: 'lib/Utils/lt-hash.d.ts' }
	},
	{
		name: 'exports map added',
		run: 'package',
		apply: r => {
			const pj = JSON.parse(readFileSync(join(r, 'package.json'), 'utf8'))
			pj.exports = { '.': './lib/index.js' }
			pj.engines = { node: '>=22.0.0' }
			writeFileSync(join(r, 'package.json'), JSON.stringify(pj, null, 2))
		},
		expect: [
			{ check: 'package-json', kind: 'exports-added' },
			{ check: 'package-json', kind: 'engines-narrowed', id: 'engines.node' }
		]
	},
	{
		name: 'enum value changed (runtime + types)',
		apply: r => {
			replaceIn(
				r,
				'lib/Types/index.js',
				'DisconnectReason["loggedOut"] = 401] = "loggedOut"',
				'DisconnectReason["loggedOut"] = 499] = "loggedOut"'
			)
		},
		expect: { check: 'runtime', kind: 'value-changed', id: '<root>:DisconnectReason.loggedOut' }
	},
	{
		name: 'function export removed (runtime + types)',
		apply: r => {
			// an export nothing inside the package imports, so the rest still links
			replaceIn(r, 'lib/Utils/generics.js', 'export const delayCancellable = ', 'const delayCancellable = ')
			// (a non-exported declaration in a .d.ts module is still exported, so rename it instead)
			replaceIn(
				r,
				'lib/Utils/generics.d.ts',
				'export declare const delayCancellable',
				'export declare const delayCancellableRenamed'
			)
		},
		expect: [
			{ check: 'runtime', kind: 'export-removed', id: 'lib/Utils/generics.js:delayCancellable' },
			{ check: 'runtime', kind: 'export-removed', id: '<root>:delayCancellable' },
			{ check: 'types', kind: 'value-removed', id: '<root>:delayCancellable' }
		]
	},
	{
		name: 'protobuf enum member removed',
		// the bindings come from protococktail, which both sides of the gate share, so take it away in the re-export
		apply: r =>
			writeFileSync(
				join(r, 'WAProto/index.js'),
				`import all, { proto as full } from 'protococktail'
const { HOSTED, 1: name, ...ADVEncryptionType } = full.ADVEncryptionType
export const proto = { ...full, ADVEncryptionType }
export default all
`
			),
		expect: { check: 'runtime', kind: 'export-removed', id: 'WAProto/index.js:proto.ADVEncryptionType.HOSTED' }
	},
	{
		name: 'protobuf interface field removed (types)',
		apply: r => {
			const types = join(baselineDir, 'project/node_modules/protococktail/index.d.ts')
			writeFileSync(join(r, 'WAProto/index.d.ts'), readFileSync(types, 'utf8'))
			replaceIn(r, 'WAProto/index.d.ts', '        keyIndex?: (number|null);\n', '')
			replaceIn(r, 'lib/index.d.ts', "export { proto } from 'protococktail'", "export { proto } from '../WAProto/index.js'")
		},
		expect: { check: 'types', kind: 'type-members-removed', id: '<root>:proto.IADVDeviceIdentity' }
	},
	{
		name: 'socket method removed (runtime socket + types)',
		apply: r => {
			replaceIn(r, 'lib/Socket/chats.js', '        fetchStatus,\n', '')
			replaceInDts(r, 'lib/Socket', /^ *fetchStatus: \(.*\n/gm, '')
		},
		expect: [
			{ check: 'socket', kind: 'member-removed', id: 'sock.fetchStatus' },
			{ check: 'types', kind: 'type-members-removed', id: '<root>:WASocket' }
		]
	},
	{
		name: 'socket method parameter narrowed (types)',
		apply: r =>
			replaceInDts(r, 'lib/Socket', /sendMessage: \(jid: string,/g, 'sendMessage: (jid: `${string}@s.whatsapp.net`,'),
		expect: { check: 'types', kind: 'output-member-changed', id: '<root>:WASocket["sendMessage"]' }
	},
	{
		// UserFacingSocketConfig is Partial<SocketConfig>, so a new required SocketConfig key is
		// only a break for SocketConfig itself; a narrowed option type breaks both.
		name: 'new required SocketConfig key (types)',
		apply: r =>
			replaceIn(
				r,
				'lib/Types/Socket.d.ts',
				'    printQRInTerminal?: boolean;',
				'    printQRInTerminal?: boolean;\n    requiredNewOption: string;'
			),
		expect: { check: 'types', kind: 'type-old-not-assignable-to-new', id: '<root>:SocketConfig' }
	},
	{
		name: 'socket config option narrowed (types)',
		apply: r =>
			replaceIn(r, 'lib/Types/Socket.d.ts', '    connectTimeoutMs: number;', '    connectTimeoutMs: 1000 | 2000;'),
		expect: [
			{ check: 'types', kind: 'input-member-narrowed', id: '<root>:UserFacingSocketConfig["connectTimeoutMs"]' },
			{ check: 'types', kind: 'value-incompatible', id: '<root>:makeWASocket' }
		]
	},
	{
		name: 'exported function parameter narrowed (types)',
		apply: r =>
			replaceIn(
				r,
				'lib/WABinary/jid-utils.d.ts',
				'export declare const jidDecode: (jid: string | undefined) =>',
				'export declare const jidDecode: (jid: string) =>'
			),
		expect: { check: 'types', kind: 'value-incompatible', id: '<root>:jidDecode' }
	},
	{
		name: 'enum member removed from declarations (types)',
		apply: r => replaceIn(r, 'lib/Types/index.d.ts', '    connectionReplaced = 440,\n', ''),
		expect: { check: 'types', kind: 'enum-members-removed', id: '<root>:DisconnectReason' }
	},
	{
		name: 'WA Web version bump is accepted via config.json',
		apply: r =>
			replaceIn(
				r,
				'lib/Defaults/index.js',
				'const version = [2, 3000, 1060042243];',
				'const version = [2, 3000, 1999999999];'
			),
		expect: {
			check: 'runtime',
			kind: 'value-changed',
			id: '<root>:DEFAULT_CONNECTION_CONFIG.version[2]',
			severity: 'accepted'
		}
	},
	{
		name: 'interface member removed (types)',
		apply: r => replaceIn(r, 'lib/Types/Contact.d.ts', '    lid?: string;\n', ''),
		expect: { check: 'types', kind: 'type-members-removed', id: '<root>:Contact' }
	}
]

const runGate = (tgz, jsonOut) => {
	const res = spawnSync(
		process.execPath,
		[join(scriptDir, 'check.mjs'), '--work-dir', workDir, '--candidate', tgz, '--json', jsonOut],
		{ encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }
	)
	if (res.status === 2 || !readdirSync(dirname(jsonOut)).includes('report.json')) {
		throw new Error(`gate crashed:\n${res.stderr}`)
	}

	return { status: res.status, report: JSON.parse(readFileSync(jsonOut, 'utf8')) }
}

const pack = (root, out) => execFileSync('tar', ['-czf', out, '-C', dirname(root), 'package'])

const main = async () => {
	rmSync(testDir, { recursive: true, force: true })
	mkdirSync(testDir, { recursive: true })
	// make sure the baseline is fetched/installed
	try {
		readdirSync(baselineDir)
	} catch {
		throw new Error(`run check.mjs once first so that ${baselineDir} exists`)
	}

	const baseTgz = join(
		baselineDir,
		readdirSync(baselineDir).find(f => f.endsWith('.tgz'))
	)
	let failed = 0

	// 1. untouched copy must pass
	{
		const dir = join(testDir, 'identity')
		mkdirSync(dir, { recursive: true })
		execFileSync('tar', ['-xzf', baseTgz, '-C', dir])
		const tgz = join(dir, 'candidate.tgz')
		pack(join(dir, 'package'), tgz)
		const { status, report } = runGate(tgz, join(dir, 'report.json'))
		const ok = status === 0 && report.summary.breaking === 0 && report.summary.warning === 0
		console.log(`${ok ? 'ok  ' : 'FAIL'} identity: baseline vs itself -> ${JSON.stringify(report.summary)}`)
		if (!ok) failed++
	}

	// 2. seeded breaks, one gate run per group
	for (const runName of [...new Set(MUTATIONS.map(m => m.run ?? 'code'))]) {
		const group = MUTATIONS.filter(m => (m.run ?? 'code') === runName)
		const dir = join(testDir, `mutated-${runName}`)
		mkdirSync(dir, { recursive: true })
		execFileSync('tar', ['-xzf', baseTgz, '-C', dir])
		const root = join(dir, 'package')
		for (const m of group) m.apply(root)
		const tgz = join(dir, 'candidate.tgz')
		pack(root, tgz)
		const { status, report } = runGate(tgz, join(dir, 'report.json'))
		console.log(`-- run "${runName}": exit ${status}, ${JSON.stringify(report.summary)}`)
		if (status !== 1) {
			console.log(`FAIL ${runName}: expected exit 1, got ${status}`)
			failed++
		}

		for (const m of group) {
			for (const e of [m.expect].flat()) {
				const hit = report.findings.find(
					f =>
						f.check === e.check &&
						f.kind === e.kind &&
						(!e.id || f.id === e.id) &&
						f.severity === (e.severity ?? 'breaking')
				)
				console.log(
					`${hit ? 'ok  ' : 'FAIL'} ${m.name}: ${e.check}/${e.kind} ${e.id ?? ''} [${e.severity ?? 'breaking'}]`
				)
				if (!hit) failed++
			}
		}
	}

	console.log(failed ? `\n${failed} self-test expectation(s) failed` : '\nall self-test expectations met')
	process.exit(failed ? 1 : 0)
}

main().catch(err => {
	console.error(err)
	process.exit(2)
})
