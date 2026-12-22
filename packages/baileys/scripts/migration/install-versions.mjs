#!/usr/bin/env node
// Installs the old Baileys releases the migration matrix needs, one npm prefix
// per version under --scratch. Install scripts are never run: the packages are
// only ever imported by generate-fixtures.mjs and check-rollback.mjs.
//
// Usage: node scripts/migration/install-versions.mjs --scratch <dir> [--versions a,b] [--jobs 4]
import { spawn } from 'node:child_process'
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { ALL_VERSIONS, packageDirFor } from './versions.mjs'

const { values } = parseArgs({
	options: {
		scratch: { type: 'string' },
		versions: { type: 'string' },
		jobs: { type: 'string', default: '4' },
		force: { type: 'boolean', default: false }
	}
})

if (!values.scratch) {
	console.error('pass --scratch <dir>')
	process.exit(2)
}

const scratch = resolve(values.scratch)
const versions = values.versions ? values.versions.split(',') : ALL_VERSIONS

const installed = async version => {
	try {
		const pkg = JSON.parse(await readFile(join(packageDirFor(scratch, version), 'package.json'), 'utf-8'))
		return pkg.version === version
	} catch {
		return false
	}
}

const install = async version => {
	const prefix = join(scratch, version)
	await mkdir(prefix, { recursive: true })
	const manifest = join(prefix, 'package.json')
	await access(manifest).catch(() =>
		writeFile(manifest, JSON.stringify({ name: `migration-${version}`, private: true }, null, 2))
	)
	const args = [
		'install',
		'--prefix',
		prefix,
		`baileys@${version}`,
		'--ignore-scripts',
		'--legacy-peer-deps',
		'--no-audit',
		'--no-fund'
	]
	const started = Date.now()
	const output = []
	const code = await new Promise(done => {
		const child = spawn('npm', args, { stdio: ['ignore', 'pipe', 'pipe'] })
		child.stdout.on('data', d => output.push(d))
		child.stderr.on('data', d => output.push(d))
		child.on('close', done)
	})
	await writeFile(join(prefix, 'install.log'), Buffer.concat(output))
	const seconds = Math.round((Date.now() - started) / 1000)
	return { version, ok: code === 0 && (await installed(version)), seconds, code }
}

const queue = []
for (const version of versions) {
	if (!values.force && (await installed(version))) {
		console.log(`skip ${version} (already installed)`)
		continue
	}

	queue.push(version)
}

const results = []
const workers = Array.from({ length: Math.max(1, Number(values.jobs)) }, async () => {
	while (queue.length) {
		const version = queue.shift()
		const result = await install(version)
		results.push(result)
		console.log(`${result.ok ? 'ok  ' : 'FAIL'} ${version} (${result.seconds}s, exit ${result.code})`)
	}
})
await Promise.all(workers)

const failed = results.filter(r => !r.ok)
if (failed.length) {
	console.error(`failed: ${failed.map(r => r.version).join(', ')} (see <scratch>/<version>/install.log)`)
	process.exit(1)
}
