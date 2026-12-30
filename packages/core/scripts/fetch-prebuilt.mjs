#!/usr/bin/env node
// Prebuilt fetcher for baileys-core (run from the monorepo ROOT postinstall).
//
// Goal: a fresh clone of the Baileys monorepo should "just work" with `pnpm install`,
// even on machines without the Rust/wasm toolchain. We download the prebuilt artifacts
// from the registry and copy dist/ + pkg/ into the workspace package. If the bridge has
// already been built (or fetched) locally, we leave it alone.
//
// This is intentionally NOT the published package's postinstall: registry consumers receive
// the runtime entry points and WASM assets in the npm tarball, and `scripts/` is not included
// in the published `files`. This script only ever runs inside the monorepo.
//
// The version fetched comes from dist.sha256 (the last *published*, checksummed release),
// NOT package.json — so bumping the in-repo version before cutting its release can't make
// every install try to pull an unpublished tarball.
//
// Skip the download if:
//   - all prebuilt artifacts already exist, or
//   - BAILEYS_CORE_SKIP_PREBUILT=1.

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
	copyFileSync,
	createReadStream,
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync
} from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const root = resolve(dirname(__filename), '..')

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const { name } = pkg

const distDir = join(root, 'dist')
const pkgDir = join(root, 'pkg')
const checksumFile = join(root, 'dist.sha256')

// The pinned 0.5.5 prebuilt predates the dedicated CommonJS entry point and external WASM
// assets. Keep its expected artifacts separate so checksummed installs remain usable until
// the next bridge release updates dist.sha256.
const BASE_ARTIFACTS = ['dist/index.js', 'dist/index.d.ts', 'pkg/baileys_core.d.ts']
const CJS_ARTIFACT = 'dist/index.cjs'
// Added in 0.6.2. For an older pinned release it becomes a re-export, which works unless it is bundled.
const BUN_ARTIFACT = 'dist/index.bun.js'
const WASM_ARTIFACTS = ['dist/wasm/simd.wasm', 'dist/wasm/nosimd.wasm']
// `dist/index.d.ts` takes types from these; releases before them don't have the files.
const TYPE_MODULES = ['sender-keys', 'snapshot-operations']
const LEGACY_LOCAL_ARTIFACTS = [...BASE_ARTIFACTS, CJS_ARTIFACT]
const EXTERNAL_LOCAL_ARTIFACTS = [...LEGACY_LOCAL_ARTIFACTS, ...WASM_ARTIFACTS]

if (process.env.BAILEYS_CORE_SKIP_PREBUILT === '1' || process.env.WHATSAPP_RUST_BRIDGE_SKIP_PREBUILT === '1') {
	console.log('[baileys-core] BAILEYS_CORE_SKIP_PREBUILT=1, skipping prebuilt fetch.')
	process.exit(0)
}

// Reject partial external builds while still accepting the checksummed legacy inline bundle.
if (hasCompleteLocalArtifacts()) {
	if (!existsSync(join(root, BUN_ARTIFACT))) writeBunReexport()
	console.log('[baileys-core] dist artifacts already present, skipping prebuilt fetch.')
	process.exit(0)
}

// Resolve which published release to fetch from dist.sha256, NOT from package.json.
// core-release.yml only writes dist.sha256 AFTER a version is published, so the release
// named there is always on npm and always matches the pinned hash. The line reads
// `<sha256>  <package>@<version>`. Without a pin there is nothing trustworthy to fetch:
// build from source instead.
if (!existsSync(checksumFile)) {
	console.warn(
		'[baileys-core] No dist.sha256 pin yet (no published core release to fetch). ' +
			'Build it from source: pnpm --filter baileys-core build ' +
			'(needs cargo, wasm-pack and wasm-opt).'
	)
	process.exit(0)
}

const [expectedSha, spec = ''] = readFileSync(checksumFile, 'utf8').trim().split(/\s+/)
const at = spec.lastIndexOf('@')
if (!expectedSha || at <= 0 || spec.slice(0, at) !== name) {
	console.warn(`[baileys-core] dist.sha256 does not pin a ${name} release ("${spec}"); skipping prebuilt fetch.`)
	process.exit(0)
}

const version = spec.slice(at + 1)

console.log(`[baileys-core] Fetching prebuilt ${name}@${version} from npm...`)

let tmpDir
try {
	tmpDir = await mkdtemp(join(tmpdir(), 'baileys-core-'))

	const packResult = spawnSync(
		'npm',
		['pack', `${name}@${version}`, '--silent', '--pack-destination', tmpDir],
		{ stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8', timeout: 120_000 }
	)
	if (packResult.error) {
		// ENOENT => npm not on PATH; ETIMEDOUT => the 120s registry timeout fired.
		throw new Error(`could not run \`npm pack\` (${packResult.error.code ?? packResult.error.message})`)
	}
	if (packResult.status !== 0) {
		throw new Error(`npm pack exited with status ${packResult.status}`)
	}

	const tarballName = packResult.stdout.trim().split('\n').pop()
	if (!tarballName) {
		throw new Error('npm pack did not print a tarball name')
	}
	const tarballPath = join(tmpDir, tarballName)

	{
		const actual = await sha256File(tarballPath)
		if (expectedSha !== actual) {
			throw new Error(
				`prebuilt tarball SHA-256 mismatch:\n  expected ${expectedSha}\n  got      ${actual}\n` +
					'If this is intentional, regenerate dist.sha256 ' +
					'(or set BAILEYS_CORE_SKIP_PREBUILT=1).'
			)
		}
	}

	mkdirSync(distDir, { recursive: true })
	mkdirSync(pkgDir, { recursive: true })

	const tarResult = spawnSync('tar', ['-xzf', tarballPath, '-C', tmpDir], {
		stdio: 'inherit',
		timeout: 120_000
	})
	if (tarResult.error) {
		throw new Error(`could not run \`tar\` (${tarResult.error.code ?? tarResult.error.message})`)
	}
	if (tarResult.status !== 0) {
		throw new Error(`tar -xzf exited with status ${tarResult.status}`)
	}

	const pkgRoot = join(tmpDir, 'package')

	// Validate against the SOURCE (the freshly-extracted tarball), not the destination: a
	// stale artifact left in dist/ or pkg/ from an earlier build must not mask a truncated
	// tarball and let a partial fetch report success.
	const typeArtifacts = typeModulesOf(pkgRoot)
	const missing = [...BASE_ARTIFACTS, ...typeArtifacts].filter(file => !existsSync(join(pkgRoot, file)))
	if (missing.length) {
		throw new Error(`tarball did not contain expected artifact(s): ${missing.join(', ')}`)
	}

	const packedWasmArtifacts = WASM_ARTIFACTS.filter(file => existsSync(join(pkgRoot, file)))
	if (packedWasmArtifacts.length > 0 && packedWasmArtifacts.length !== WASM_ARTIFACTS.length) {
		throw new Error('tarball contained only one of the required SIMD/non-SIMD WASM assets')
	}
	const usesExternalWasm = packedWasmArtifacts.length === WASM_ARTIFACTS.length
	const packedCjs = join(pkgRoot, CJS_ARTIFACT)
	if (usesExternalWasm && !existsSync(packedCjs)) {
		throw new Error('tarball with external WASM assets did not contain dist/index.cjs')
	}
	if (!usesExternalWasm && !isLegacySelfContainedBundle(join(pkgRoot, 'dist/index.js'))) {
		throw new Error('tarball contained neither external WASM assets nor a legacy inline bundle')
	}

	const artifactsToCopy = usesExternalWasm
		? [...BASE_ARTIFACTS, ...typeArtifacts, ...WASM_ARTIFACTS]
		: [...BASE_ARTIFACTS, ...typeArtifacts]
	if (existsSync(join(pkgRoot, BUN_ARTIFACT))) {
		artifactsToCopy.push(BUN_ARTIFACT)
	} else {
		writeBunReexport()
	}
	for (const file of artifactsToCopy) {
		const dst = join(root, file)
		mkdirSync(dirname(dst), { recursive: true })
		copyFileSync(join(pkgRoot, file), dst)
	}

	const localCjs = join(root, CJS_ARTIFACT)
	if (existsSync(packedCjs)) {
		copyFileSync(packedCjs, localCjs)
	} else {
		const esm = readFileSync(join(pkgRoot, 'dist/index.js'), 'utf8')
		writeFileSync(localCjs, convertSelfContainedEsmBundleToCommonJs(esm))
		console.log('[baileys-core] generated CommonJS entry point from legacy prebuilt.')
	}

	const expectedLocalArtifacts = usesExternalWasm ? EXTERNAL_LOCAL_ARTIFACTS : LEGACY_LOCAL_ARTIFACTS
	const missingLocal = expectedLocalArtifacts.filter(file => !existsSync(join(root, file)))
	if (missingLocal.length) {
		throw new Error(`failed to install expected artifact(s): ${missingLocal.join(', ')}`)
	}

	console.log('[baileys-core] prebuilt artifacts installed.')
} catch (err) {
	console.error('[baileys-core] failed to fetch prebuilt artifacts:')
	console.error(`  ${err.message}`)
	console.error(
		'\nIf you are working on the Rust crate, build locally with:\n' +
			'  pnpm --filter baileys-core build\n' +
			'and re-run install with BAILEYS_CORE_SKIP_PREBUILT=1 to suppress this hook.\n'
	)
	process.exit(1)
} finally {
	if (tmpDir) {
		try {
			rmSync(tmpDir, { recursive: true, force: true })
		} catch {
			// best-effort cleanup
		}
	}
}

async function sha256File(path) {
	const hash = createHash('sha256')
	for await (const chunk of createReadStream(path)) {
		hash.update(chunk)
	}
	return hash.digest('hex')
}

function writeBunReexport() {
	writeFileSync(join(root, BUN_ARTIFACT), "export * from './index.js'\n")
}

/** The declaration files that the `dist/index.d.ts` of a package refers to. */
function typeModulesOf(packageRoot) {
	const index = join(packageRoot, 'dist/index.d.ts')
	if (!existsSync(index)) return []
	const declarations = readFileSync(index, 'utf8')
	return TYPE_MODULES.filter(name => declarations.includes(`./${name}.js`)).map(name => `dist/${name}.d.ts`)
}

function hasCompleteLocalArtifacts() {
	if (!LEGACY_LOCAL_ARTIFACTS.every(file => existsSync(join(root, file)))) {
		return false
	}
	if (!typeModulesOf(root).every(file => existsSync(join(root, file)))) {
		return false
	}
	if (WASM_ARTIFACTS.every(file => existsSync(join(root, file)))) {
		return true
	}
	return isLegacySelfContainedBundle(join(root, 'dist/index.js'))
}

function isLegacySelfContainedBundle(path) {
	try {
		return readFileSync(path, 'utf8').includes('AGFzbQE')
	} catch {
		return false
	}
}

function convertSelfContainedEsmBundleToCommonJs(source) {
	const exportBlock = /\nexport \{\n([\s\S]*?)\n\};\s*$/.exec(source)
	if (!exportBlock?.[1] || exportBlock.index === undefined) {
		throw new Error('legacy ESM bundle did not end with the expected named-export block')
	}

	const entries = exportBlock[1]
		.split(',')
		.map(entry => entry.trim())
		.filter(Boolean)
		.map(entry => {
			const parts = entry.split(/\s+as\s+/)
			if (parts.length === 1) {
				return `  ${entry}`
			}
			if (parts.length === 2) {
				return `  ${JSON.stringify(parts[1])}: ${parts[0]}`
			}
			throw new Error(`could not convert ESM export: ${entry}`)
		})

	const commonJs = `${source.slice(0, exportBlock.index)}\nmodule.exports = {\n${entries.join(',\n')}\n};\n`
	if (/^\s*(?:import|export)\s/m.test(commonJs) || commonJs.includes('import.meta')) {
		throw new Error('legacy ESM bundle contains unsupported module syntax')
	}

	return commonJs
}
