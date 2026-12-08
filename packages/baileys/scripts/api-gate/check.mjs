#!/usr/bin/env node
// Public API gate: fails when the package about to be released removes or narrows anything
// that the baseline release (default: the published baileys@7.0.2) offered to consumers.
//
// See README.md in this directory for what each check covers and what it cannot see.

import { execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { cpus } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { checkTypes, stripNonPublic } from './types.mjs'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const pkgRoot = resolve(scriptDir, '../..')
const require = createRequire(import.meta.url)

const ALL_CHECKS = ['tarball', 'package-json', 'runtime', 'types', 'socket']

const { values: args } = parseArgs({
	options: {
		baseline: { type: 'string' },
		candidate: { type: 'string' },
		'work-dir': { type: 'string' },
		config: { type: 'string', default: join(scriptDir, 'config.json') },
		only: { type: 'string' },
		json: { type: 'string' },
		'strict-types': { type: 'boolean', default: false },
		concurrency: { type: 'string' },
		help: { type: 'boolean', short: 'h' }
	}
})

if (args.help) {
	console.log(`usage: node scripts/api-gate/check.mjs [options]

  --baseline <spec|tgz>   npm spec or local .tgz of the baseline (default: config.json "baseline")
  --candidate <tgz>       tarball to check (default: clean lib/, then \`pnpm pack\` packages/baileys)
  --work-dir <dir>        scratch dir (default: packages/baileys/node_modules/.cache/api-gate)
  --config <file>         config with baseline, inputTypes/outputTypes and accepted differences
  --only <list>           comma list of: ${ALL_CHECKS.join(', ')}
  --json <file>           also write the full report as JSON
  --strict-types          treat type "warning" findings as breaking
  --concurrency <n>       parallel node processes for the runtime check`)
	process.exit(0)
}

const config = JSON.parse(readFileSync(args.config, 'utf8'))
const workDir = resolve(args['work-dir'] ?? join(pkgRoot, 'node_modules/.cache/api-gate'))
const only = new Set(args.only ? args.only.split(',').map(s => s.trim()) : ALL_CHECKS)
const concurrency = Number(args.concurrency ?? Math.max(2, Math.min(8, cpus().length)))
const log = (...a) => console.error(...a)

// ---------------------------------------------------------------------------------------------
// helpers

const sh = (cmd, cmdArgs, opts = {}) =>
	execFileSync(cmd, cmdArgs, {
		encoding: 'utf8',
		maxBuffer: 256 * 1024 * 1024,
		stdio: ['ignore', 'pipe', 'pipe'],
		...opts
	})

const run = (cmd, cmdArgs, opts = {}) =>
	new Promise(res => {
		execFile(
			cmd,
			cmdArgs,
			{ encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 120_000, ...opts },
			(err, stdout, stderr) => res({ err, stdout, stderr })
		)
	})

const pool = async (items, n, fn) => {
	const results = new Array(items.length)
	let next = 0
	await Promise.all(
		Array.from({ length: Math.min(n, items.length) }, async () => {
			while (next < items.length) {
				const i = next++
				results[i] = await fn(items[i], i)
			}
		})
	)
	return results
}

const tarList = tgz =>
	sh('tar', ['-tzf', tgz])
		.split('\n')
		.filter(Boolean)
		.filter(p => !p.endsWith('/'))
		.map(p => p.replace(/^package\//, ''))
		.sort()

const tarReadJson = (tgz, file) => JSON.parse(sh('tar', ['-xzOf', tgz, `package/${file}`]))
const tarReadText = (tgz, file) => {
	try {
		return sh('tar', ['-xzOf', tgz, `package/${file}`])
	} catch {
		return null
	}
}

const pnpm = () => {
	for (const [cmd, pre] of [
		['pnpm', []],
		['corepack', ['pnpm']]
	]) {
		try {
			sh(cmd, [...pre, '--version'])
			return [cmd, pre]
		} catch {}
	}

	throw new Error('pnpm not found (tried `pnpm` and `corepack pnpm`)')
}

const workspaceVersion = name => {
	try {
		return JSON.parse(readFileSync(require.resolve(`${name}/package.json`), 'utf8')).version
	} catch {
		return null
	}
}

// Install a tarball the way a consumer would (registry deps, no lifecycle scripts) into its own
// project dir. @types/node and @types/ws are pinned to the workspace versions on both sides so
// the type check compares baileys' own declarations, not drift in ambient types.
const installTarball = (tgz, projectDir, localDeps = []) => {
	rmSync(projectDir, { recursive: true, force: true })
	mkdirSync(projectDir, { recursive: true })
	writeFileSync(
		join(projectDir, 'package.json'),
		JSON.stringify({ name: 'api-gate-project', private: true, type: 'module' })
	)
	const extras = ['@types/node', '@types/ws'].map(n => {
		const v = workspaceVersion(n)
		return v ? `${n}@${v}` : n
	})
	sh(
		'npm',
		[
			'install',
			'--ignore-scripts',
			'--no-audit',
			'--no-fund',
			'--no-package-lock',
			'--loglevel=error',
			tgz,
			...localDeps,
			...extras
		],
		{ cwd: projectDir }
	)
	// ESM entry that resolves `baileys` exactly like a consumer's `import ... from 'baileys'`
	writeFileSync(join(projectDir, 'root-entry.mjs'), "export * from 'baileys'\nexport { default } from 'baileys'\n")
	return join(projectDir, 'node_modules', 'baileys')
}

const globToRegExp = glob => new RegExp(`^${glob.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`)

// ---------------------------------------------------------------------------------------------
// prepare baseline + candidate

// `baileys@latest` / ranges are resolved to an exact version first so that the cache below is
// keyed by what was actually fetched.
const resolveSpec = spec => {
	if (spec.endsWith('.tgz') || /@\d+\.\d+\.\d+(-[\w.]+)?$/.test(spec)) return spec
	const at = spec.lastIndexOf('@')
	const name = at > 0 ? spec.slice(0, at) : spec
	let version = JSON.parse(sh('npm', ['view', spec, 'version', '--json']))
	if (Array.isArray(version)) version = version[version.length - 1]
	return `${name}@${version}`
}

// `localDeps` are the workspace packages the candidate is installed with (protococktail,
// libsignal, @whiskeysockets/baileys-core). The baseline gets the same tarballs. Its manifest uses
// caret ranges, so installed alone it would take whatever is newest on npm, while the candidate
// uses the workspace copy. protococktail is published from the nightly update PR before that PR
// is merged, so the two sides would compare two protococktail revisions and report every `proto`
// change as a Baileys break. A consumer of either release resolves the same range to the same
// version, so holding these packages equal compares Baileys' own surface. When the baseline's
// range does not accept the workspace version (a new major), npm nests the version the baseline
// asks for under it, and the difference is still reported.
const prepareBaseline = (localDeps = []) => {
	const spec = resolveSpec(args.baseline ?? config.baseline)
	const dir = join(workDir, 'baseline', spec.replace(/[^\w.@-]+/g, '_'))
	mkdirSync(dir, { recursive: true })
	let tgz
	if (spec.endsWith('.tgz') && existsSync(spec)) {
		tgz = resolve(spec)
	} else {
		tgz = readdirSync(dir).find(f => f.endsWith('.tgz'))
		if (tgz) {
			tgz = join(dir, tgz)
		} else {
			log(`  fetching ${spec} from the registry`)
			const name = sh('npm', ['pack', spec, '--pack-destination', dir, '--silent'], { cwd: dir })
				.trim()
				.split('\n')
				.pop()
			tgz = join(dir, name)
		}
	}

	const projectDir = join(dir, 'project')
	const stamp = join(dir, 'installed.stamp')
	// the workspace tarballs keep their file names across revisions, so they are stamped by content
	const stampValue = [
		`${tgz}:${statSync(tgz).size}`,
		...localDeps.map(f => `${basename(f)}:${createHash('sha256').update(readFileSync(f)).digest('hex')}`)
	].join('\n')
	let pkgDir = join(projectDir, 'node_modules', 'baileys')
	if (!existsSync(stamp) || readFileSync(stamp, 'utf8') !== stampValue || !existsSync(pkgDir)) {
		log(`  installing baseline into ${projectDir}`)
		pkgDir = installTarball(tgz, projectDir, localDeps)
		// TypeScript merges packages with the same name@version into one copy. Candidate builds
		// usually carry the baseline's version until release, which would make the type check
		// compare the baseline with itself, so the installed baseline is renamed.
		const manifestPath = join(pkgDir, 'package.json')
		const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
		manifest.name = 'baileys-api-gate-baseline'
		writeFileSync(manifestPath, JSON.stringify(manifest, null, 2))
		writeFileSync(stamp, stampValue)
	}

	return { spec, tgz, projectDir, pkgDir }
}

// `workspace:` dependencies (e.g. @whiskeysockets/baileys-core) may not be on npm yet when a
// release is checked. Pack them from the workspace, as published they will be the same files.
const packWorkspaceDeps = packDir => {
	rmSync(packDir, { recursive: true, force: true })
	mkdirSync(packDir, { recursive: true })
	const manifest = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8'))
	const wanted = Object.entries({ ...manifest.dependencies, ...manifest.optionalDependencies })
		.filter(([, spec]) => String(spec).startsWith('workspace:'))
		.map(([name]) => name)
	const packagesDir = dirname(pkgRoot)
	const tarballs = []
	for (const name of wanted) {
		const dirName = readdirSync(packagesDir).find(d => {
			const file = join(packagesDir, d, 'package.json')
			return existsSync(file) && JSON.parse(readFileSync(file, 'utf8')).name === name
		})
		if (!dirName) throw new Error(`workspace dependency ${name} not found under ${packagesDir}`)
		const [cmd, pre] = pnpm()
		log(`  packing workspace dependency ${name}`)
		const before = new Set(readdirSync(packDir))
		sh(cmd, [...pre, 'pack', '--pack-destination', packDir], {
			cwd: join(packagesDir, dirName),
			stdio: ['ignore', 'pipe', 'inherit']
		})
		const made = readdirSync(packDir).find(f => f.endsWith('.tgz') && !before.has(f))
		if (!made) throw new Error(`pnpm pack produced no tarball for ${name}`)
		tarballs.push(join(packDir, made))
	}

	return tarballs
}

const prepareCandidate = () => {
	const dir = join(workDir, 'candidate')
	let tgz
	let localDeps = []
	if (args.candidate) {
		tgz = resolve(args.candidate)
	} else {
		const packDir = join(dir, 'pack')
		rmSync(packDir, { recursive: true, force: true })
		mkdirSync(packDir, { recursive: true })
		// stale lib/ files would hide removals, so always build from scratch
		rmSync(join(pkgRoot, 'lib'), { recursive: true, force: true })
		const [cmd, pre] = pnpm()
		log('  building and packing packages/baileys (pnpm pack)')
		sh(cmd, [...pre, 'pack', '--pack-destination', packDir], { cwd: pkgRoot, stdio: ['ignore', 'pipe', 'inherit'] })
		const name = readdirSync(packDir).find(f => f.endsWith('.tgz'))
		if (!name) throw new Error('pnpm pack produced no tarball')
		tgz = join(packDir, name)
		localDeps = packWorkspaceDeps(join(dir, 'pack-deps'))
	}

	const projectDir = join(dir, 'project')
	const pkgDir = join(projectDir, 'node_modules', 'baileys')
	// the file-list and manifest checks read the tarball directly
	if (['runtime', 'socket', 'types'].some(c => only.has(c))) {
		log(`  installing candidate into ${projectDir}`)
		installTarball(tgz, projectDir, localDeps)
	}

	return { spec: basename(tgz), tgz, projectDir, pkgDir, localDeps }
}

// ---------------------------------------------------------------------------------------------
// checks. Each returns a list of findings: { check, kind, id, severity, message }

const checkTarball = (base, cand) => {
	const before = tarList(base.tgz)
	const after = new Set(tarList(cand.tgz))
	return before
		.filter(p => !after.has(p))
		.map(p => ({
			check: 'tarball',
			kind: 'file-removed',
			id: p,
			severity: 'breaking',
			message: `${p} is no longer published`
		}))
}

const parseMinNode = range => {
	const m = /^\s*>=\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?\s*$/.exec(range ?? '')
	return m ? [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)] : null
}

const cmpVer = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]

const checkPackageJson = (base, cand) => {
	const a = tarReadJson(base.tgz, 'package.json')
	const b = tarReadJson(cand.tgz, 'package.json')
	const out = []
	const f = (kind, id, severity, message) => out.push({ check: 'package-json', kind, id, severity, message })

	for (const field of ['main', 'types', 'typings', 'type', 'module', 'browser', 'bin']) {
		const x = JSON.stringify(a[field])
		const y = JSON.stringify(b[field])
		if (x !== y) f('field-changed', field, 'breaking', `"${field}": ${x ?? 'unset'} -> ${y ?? 'unset'}`)
	}

	if (b.exports !== undefined && a.exports === undefined) {
		f(
			'exports-added',
			'exports',
			'breaking',
			'an "exports" map was added; it closes every deep import not listed in it'
		)
	} else if (JSON.stringify(a.exports) !== JSON.stringify(b.exports)) {
		f('exports-changed', 'exports', 'breaking', `"exports" changed`)
	}

	for (const engine of new Set([...Object.keys(a.engines ?? {}), ...Object.keys(b.engines ?? {})])) {
		const x = a.engines?.[engine]
		const y = b.engines?.[engine]
		if (x === y) continue
		if (x !== undefined && y === undefined) continue // constraint dropped = widened
		const vx = parseMinNode(x)
		const vy = parseMinNode(y)
		if (x === undefined) {
			f('engines-narrowed', `engines.${engine}`, 'breaking', `new engine constraint ${engine}: ${y}`)
		} else if (vx && vy) {
			if (cmpVer(vy, vx) > 0) f('engines-narrowed', `engines.${engine}`, 'breaking', `${engine}: ${x} -> ${y}`)
		} else {
			f('engines-changed', `engines.${engine}`, 'breaking', `${engine}: ${x} -> ${y} (cannot prove it is not narrower)`)
		}
	}

	const peersA = a.peerDependencies ?? {}
	const peersB = b.peerDependencies ?? {}
	for (const [name, range] of Object.entries(peersB)) {
		const optional = b.peerDependenciesMeta?.[name]?.optional === true
		if (!(name in peersA)) {
			if (!optional)
				f('peer-added', `peerDependencies.${name}`, 'breaking', `new required peer dependency ${name}@${range}`)
		} else if (peersA[name] !== range) {
			f('peer-changed', `peerDependencies.${name}`, 'warning', `${name}: ${peersA[name]} -> ${range}`)
		} else if (!optional && a.peerDependenciesMeta?.[name]?.optional === true) {
			f('peer-required', `peerDependencies.${name}`, 'breaking', `${name} is no longer optional`)
		}
	}

	for (const script of ['preinstall', 'install', 'postinstall', 'prepare']) {
		const x = a.scripts?.[script]
		const y = b.scripts?.[script]
		if (x !== y && y !== undefined) {
			f('install-script-changed', `scripts.${script}`, 'warning', `${script}: ${x ?? 'unset'} -> ${y}`)
		}
	}

	const reqA = tarReadText(base.tgz, 'engine-requirements.js')
	const reqB = tarReadText(cand.tgz, 'engine-requirements.js')
	if (reqA !== null && reqB !== null && reqA !== reqB) {
		f(
			'engine-script-changed',
			'engine-requirements.js',
			'warning',
			'engine-requirements.js (run by preinstall) changed; review the Node versions it rejects'
		)
	}

	return out
}

const runtimeModules = tgz =>
	tarList(tgz).filter(p => (p.startsWith('lib/') && p.endsWith('.js')) || p === 'WAProto/index.js')

const dumpRuntime = async (side, modules) => {
	const outDir = join(workDir, 'runtime', side.name)
	rmSync(outDir, { recursive: true, force: true })
	mkdirSync(outDir, { recursive: true })
	const protoFile = join(side.pkgDir, 'WAProto/index.js')
	const results = await pool(modules, concurrency, async (mod, i) => {
		const isRoot = mod === '<root>'
		const file = isRoot ? join(side.projectDir, 'root-entry.mjs') : join(side.pkgDir, mod)
		const outFile = join(outDir, `${i}.json`)
		if (!isRoot && !existsSync(file)) return { ok: false, missing: true, error: 'module file missing' }
		const { err, stderr } = await run(
			process.execPath,
			[join(scriptDir, 'dump-module.mjs'), file, mod === 'WAProto/index.js' ? '-' : protoFile, outFile],
			{
				cwd: side.projectDir
			}
		)
		if (!existsSync(outFile))
			return { ok: false, error: `dumper crashed: ${err?.message ?? ''}\n${stderr}`.slice(0, 2000) }
		return JSON.parse(readFileSync(outFile, 'utf8'))
	})
	return Object.fromEntries(modules.map((m, i) => [m, results[i]]))
}

const checkRuntime = async (base, cand, privateMembers) => {
	const modules = ['<root>', ...runtimeModules(base.tgz)]
	log(`  runtime: importing ${modules.length} modules per side, one fresh node process each`)
	const [a, b] = await Promise.all([
		dumpRuntime({ ...base, name: 'baseline' }, modules),
		dumpRuntime({ ...cand, name: 'candidate' }, modules)
	])
	const out = []
	const notes = []
	for (const mod of modules) {
		const x = a[mod]
		const y = b[mod]
		const label = mod
		if (!x.ok) {
			notes.push(`${label}: does not load in the baseline either, skipped (${(x.error ?? '').split('\n')[0]})`)
			continue
		}

		if (!y.ok) {
			out.push({
				check: 'runtime',
				kind: y.missing ? 'module-missing' : 'module-load-failed',
				id: label,
				severity: 'breaking',
				message: y.error
			})
			continue
		}

		if (x.truncated || y.truncated) notes.push(`${label}: dump truncated, comparison is partial`)
		for (const [path, desc] of Object.entries(x.entries)) {
			const now = y.entries[path]
			if (now === undefined) {
				// `Class#member` declared private/protected in the baseline .d.ts: reachable from JS,
				// but not part of the typed API
				const member = /([^.#[\]]+#[^.#[\]]+)$/.exec(path)?.[1]
				if (member && privateMembers.has(member)) {
					out.push({
						check: 'runtime',
						kind: 'private-member-removed',
						id: `${label}:${path}`,
						severity: 'warning',
						message: `was ${desc}; declared private/protected in the baseline .d.ts`
					})
				} else {
					out.push({
						check: 'runtime',
						kind: 'export-removed',
						id: `${label}:${path}`,
						severity: 'breaking',
						message: `was ${desc}`
					})
				}
			} else if (now !== desc) {
				// an export that was undefined at load time only has to keep existing
				if (desc === 'undefined') continue
				const kindOf = d => d.split(':')[0]
				const kind = kindOf(desc) === kindOf(now) ? 'value-changed' : 'kind-changed'
				out.push({ check: 'runtime', kind, id: `${label}:${path}`, severity: 'breaking', message: `${desc} -> ${now}` })
			}
		}
	}

	return { findings: out, notes }
}

const checkSocket = async (base, cand) => {
	const dump = async (side, name) => {
		const outFile = join(workDir, `socket-${name}.json`)
		rmSync(outFile, { force: true })
		const { stderr } = await run(process.execPath, [join(scriptDir, 'dump-socket.mjs'), side.pkgDir, outFile], {
			cwd: side.projectDir,
			timeout: 60_000
		})
		if (!existsSync(outFile)) return { ok: false, error: stderr }
		return JSON.parse(readFileSync(outFile, 'utf8'))
	}

	const [a, b] = await Promise.all([dump(base, 'baseline'), dump(cand, 'candidate')])
	if (!a.ok) {
		return {
			findings: [],
			notes: [
				`baseline socket could not be constructed offline; socket surface is covered by the WASocket type check only (${a.error})`
			]
		}
	}

	if (!b.ok) {
		return {
			findings: [
				{ check: 'socket', kind: 'construct-failed', id: 'makeWASocket()', severity: 'breaking', message: b.error }
			],
			notes: []
		}
	}

	const out = []
	for (const part of ['socket', 'ev', 'ws']) {
		for (const [key, desc] of Object.entries(a[part])) {
			const now = b[part][key]
			const id = `${part === 'socket' ? 'sock' : `sock.${part}`}.${key}`
			if (now === undefined) {
				out.push({ check: 'socket', kind: 'member-removed', id, severity: 'breaking', message: `was ${desc}` })
			} else if (now !== desc && desc !== 'undefined') {
				out.push({
					check: 'socket',
					kind: 'member-kind-changed',
					id,
					severity: 'breaking',
					message: `${desc} -> ${now}`
				})
			}
		}
	}

	return {
		findings: out,
		notes: [`socket members: baseline ${Object.keys(a.socket).length}, candidate ${Object.keys(b.socket).length}`]
	}
}

const runTypes = (base, cand) => {
	const ts = require('typescript')
	const dts = tarList(base.tgz).filter(p => (p.startsWith('lib/') && p.endsWith('.d.ts')) || p === 'WAProto/index.d.ts')
	const modules = dts.map(p => {
		const js = p.replace(/\.d\.ts$/, '.js')
		return { dts: p, js, oldSpecifier: `baileys-old/${js}`, newSpecifier: `baileys/${js}` }
	})
	// the package root, through "types"/"main", exactly as `import ... from 'baileys'` resolves it
	const rootTypes = tarReadJson(base.tgz, 'package.json').types
	modules.unshift({ dts: rootTypes, js: '<root>', oldSpecifier: 'baileys-old', newSpecifier: 'baileys' })
	log(`  types: TypeScript ${ts.version}, ${modules.length} declaration modules`)
	const { findings, stats, consumerPath } = checkTypes({
		ts,
		baselinePkgDir: base.pkgDir,
		candidatePkgDir: cand.pkgDir,
		baselineDtsModules: modules,
		workDir,
		config,
		log
	})
	const notes = [
		`consumer file: ${consumerPath}`,
		`${stats.baselineExports} exports, ${stats.checks} checks, ${stats.probes} probes, ${stats.ms} ms`
	]
	for (const d of stats.unmappedDiagnostics) notes.push(`unmapped diagnostic: ${d}`)
	for (const d of stats.globalDiagnostics) notes.push(`global diagnostic: ${d}`)
	if (args['strict-types']) for (const f of findings) if (f.severity === 'warning') f.severity = 'breaking'
	return { findings, notes }
}

// ---------------------------------------------------------------------------------------------
// main

const main = async () => {
	mkdirSync(workDir, { recursive: true })
	log(`api-gate: work dir ${workDir}`)
	const cand = prepareCandidate()
	const base = prepareBaseline(cand.localDeps)
	log(`api-gate: baseline ${base.spec} vs candidate ${cand.spec}`)

	const sections = {}
	const notes = {}
	const time = async (name, fn) => {
		if (!only.has(name)) return
		const t = Date.now()
		const r = await fn()
		sections[name] = Array.isArray(r) ? r : r.findings
		notes[name] = Array.isArray(r) ? [] : r.notes
		log(`  ${name}: ${sections[name].length} finding(s) in ${Date.now() - t} ms`)
	}

	await time('tarball', () => checkTarball(base, cand))
	await time('package-json', () => checkPackageJson(base, cand))
	const privateMembers = only.has('runtime')
		? stripNonPublic({ ts: require('typescript'), pkgDir: base.pkgDir, outDir: join(workDir, 'private-scan') })
		: new Set()
	await time('runtime', () => checkRuntime(base, cand, privateMembers))
	await time('socket', () => checkSocket(base, cand))
	await time('types', () => runTypes(base, cand))

	// `message` (optional) is a regular expression the finding's message must match, so an entry
	// can accept one cause of a break on a broad id (e.g. makeWASocket) without accepting others
	const accepted = (config.accepted ?? []).map(a => ({
		...a,
		re: globToRegExp(a.id),
		messageRe: a.message ? new RegExp(a.message) : undefined
	}))
	const all = Object.values(sections).flat()
	for (const f of all) {
		const hit = accepted.find(
			a =>
				(!a.check || a.check === f.check) &&
				(!a.kind || a.kind === f.kind) &&
				a.re.test(f.id) &&
				(!a.messageRe || a.messageRe.test(f.message ?? ''))
		)
		if (hit) {
			f.accepted = hit.reason
			f.originalSeverity = f.severity
			f.severity = 'accepted'
		}
	}

	const count = sev => all.filter(f => f.severity === sev).length
	const summary = {
		breaking: count('breaking'),
		warning: count('warning'),
		info: count('info'),
		accepted: count('accepted')
	}
	const report = { baseline: base.spec, candidate: cand.spec, summary, checks: [...only], notes, findings: all }

	printReport(report, sections)
	if (args.json) writeFileSync(args.json, JSON.stringify(report, null, 2))
	if (process.env.GITHUB_STEP_SUMMARY)
		writeFileSync(process.env.GITHUB_STEP_SUMMARY, markdownReport(report, sections), { flag: 'a' })
	process.exitCode = summary.breaking > 0 ? 1 : 0
}

const printReport = (report, sections) => {
	const p = (s = '') => console.log(s)
	p(`\nAPI gate: ${report.baseline} -> ${report.candidate}`)
	for (const [name, findings] of Object.entries(sections)) {
		const rel = findings.filter(f => f.severity !== 'info')
		p(
			`\n== ${name}: ${rel.filter(f => f.severity === 'breaking').length} breaking, ${rel.filter(f => f.severity === 'warning').length} warning, ${rel.filter(f => f.severity === 'accepted').length} accepted, ${findings.length - rel.length} info`
		)
		for (const note of report.notes[name] ?? []) p(`   note: ${note}`)
		for (const sev of ['breaking', 'warning', 'accepted', 'info']) {
			for (const f of findings.filter(x => x.severity === sev)) {
				const msg = (f.message ?? '').split('\n')
				p(`   [${sev}] ${f.kind} ${f.id}${f.accepted ? ` (accepted: ${f.accepted})` : ''}`)
				for (const line of msg.slice(0, sev === 'info' ? 1 : 8)) p(`       ${line}`)
			}
		}
	}

	const s = report.summary
	p(
		`\nresult: ${s.breaking ? 'FAIL' : 'PASS'} (${s.breaking} breaking, ${s.warning} warning, ${s.accepted} accepted, ${s.info} info)`
	)
}

const markdownReport = (report, sections) => {
	const s = report.summary
	const lines = [
		`## API gate: ${s.breaking ? 'FAIL' : 'PASS'}`,
		'',
		`Baseline \`${report.baseline}\`, candidate \`${report.candidate}\`.`,
		''
	]
	lines.push('| check | breaking | warning | accepted |', '|---|---|---|---|')
	for (const [name, f] of Object.entries(sections)) {
		const c = sev => f.filter(x => x.severity === sev).length
		lines.push(`| ${name} | ${c('breaking')} | ${c('warning')} | ${c('accepted')} |`)
	}

	const bad = Object.values(sections)
		.flat()
		.filter(f => f.severity === 'breaking' || f.severity === 'warning')
	if (bad.length) {
		lines.push('', '<details><summary>findings</summary>', '', '```')
		for (const f of bad.slice(0, 300))
			lines.push(`[${f.severity}] ${f.check} ${f.kind} ${f.id}: ${(f.message ?? '').split('\n')[0]}`)
		lines.push('```', '</details>')
	}

	return lines.join('\n') + '\n'
}

main().catch(err => {
	console.error(err)
	process.exit(2)
})
