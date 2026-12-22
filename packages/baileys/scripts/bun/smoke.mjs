#!/usr/bin/env bun
// Installs the packed packages with `bun add` into an empty project, as a user would, and loads them there.
// Run `pnpm build` first.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const packages = resolve(import.meta.dirname, '../../..')
const work = mkdtempSync(join(tmpdir(), 'baileys-bun-smoke-'))
const project = join(work, 'project')

const run = (command, args, cwd = project) => {
	const result = spawnSync(command, args, { cwd, encoding: 'utf8', timeout: 180_000 })
	assert.equal(
		result.status,
		0,
		`${command} ${args.join(' ')}\n${result.error ?? ''}\n${result.stdout}\n${result.stderr}`
	)
	return result.stdout
}

const step = (name, fn) => {
	const start = performance.now()
	fn()
	console.log(`ok ${name} (${Math.round(performance.now() - start)}ms)`)
}

// uses the binary codec, Signal keys and protobufs, so the WASM core has to work and not only load
const checks = `
	const creds = baileys.initAuthCreds()
	if (creds.signedPreKey.signature.length !== 64) throw new Error('bad signature')
	const node = { tag: 'iq', attrs: { id: 'smoke' }, content: undefined }
	if (core.decodeNode(core.encodeNode(node)).attrs.id !== 'smoke') throw new Error('bad node round trip')
	if (!baileys.proto.Message.encode({ conversation: 'hi' }).finish().length) throw new Error('bad protobuf')
	const auth = await baileys.useSqliteAuthState({ dbPath: ':memory:' })
	auth.close()
	if (typeof baileys.default !== 'function') throw new Error('makeWASocket is not the default export')
	console.log('smoke ok')
`
const esm = `import * as baileys from 'baileys'\nimport * as core from 'baileys-core'\nimport 'libsignal'\n${checks}`
const cjs = `const baileys = require('baileys')\nconst core = require('baileys-core')\nrequire('libsignal')\n;(async () => {${checks}})()`

try {
	const tarballs = {}
	step('pack', () => {
		for (const directory of ['core', 'proto', 'libsignal', 'baileys']) {
			const out = join(work, directory)
			mkdirSync(out)
			run('pnpm', ['pack', '--config.ignore-scripts=true', '--pack-destination', out], join(packages, directory))
			tarballs[directory] = `file:${join(out, readdirSync(out)[0])}`
		}
	})

	step('bun install', () => {
		mkdirSync(project)
		writeFileSync(
			join(project, 'package.json'),
			JSON.stringify({
				private: true,
				type: 'module',
				dependencies: { baileys: tarballs.baileys, 'baileys-core': tarballs.core, libsignal: tarballs.libsignal },
				overrides: { 'baileys-core': tarballs.core, protococktail: tarballs.proto, libsignal: tarballs.libsignal }
			})
		)
		writeFileSync(join(project, 'smoke.mjs'), esm)
		writeFileSync(join(project, 'smoke.cjs'), cjs)
		writeFileSync(
			join(project, 'smoke.ts'),
			`import type { WASocket } from 'baileys'\nexport type Socket = WASocket\n${esm}`
		)
		run(process.execPath, ['install'])
	})

	for (const file of ['smoke.mjs', 'smoke.cjs', 'smoke.ts']) {
		step(`run ${file}`, () => assert.match(run(process.execPath, [file]), /smoke ok/))
	}

	// Bundles run from an empty directory, so nothing can come from node_modules or the project.
	const elsewhere = join(work, 'elsewhere')
	mkdirSync(elsewhere)
	mkdirSync(join(project, 'nested'))
	writeFileSync(join(project, 'nested/entry.mjs'), esm)
	step('bun build', () => {
		const out = join(work, 'bundle')
		run(process.execPath, ['build', 'smoke.ts', 'nested/entry.mjs', '--target=bun', '--outdir', out])
		for (const file of ['smoke.js', 'nested/entry.js']) {
			assert.match(run(process.execPath, [join(out, file)], elsewhere), /smoke ok/)
		}
	})

	step('bun build --compile', () => {
		const out = join(work, 'compiled')
		mkdirSync(out)
		const binary = join(out, 'smoke')
		run(process.execPath, ['build', 'smoke.ts', '--compile', '--outfile', binary])
		assert.match(run(binary, [], elsewhere), /smoke ok/)
	})
} finally {
	rmSync(work, { recursive: true, force: true })
}
