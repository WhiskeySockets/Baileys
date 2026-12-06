#!/usr/bin/env node
// One command to move protococktail to a new WhatsApp Web revision:
//   1. extract WAProto.proto and the data sets in data/ (live client, or --cellar <dir|revision>)
//   2. write metadata.json and regenerate index.js / index.d.ts
//   3. run `buf breaking` against the previous WAProto.proto and set the version:
//        breaking changes         -> <major + 1>.<revision>.0 (Baileys stays on ^<major> until a
//                                    Baileys patch adapts to the change and moves to the new major)
//        new revision, compatible -> <major>.<revision>.0
//        same revision, changed   -> <major>.<revision>.<patch + 1>
//   4. copy WAProto.proto to packages/baileys/WAProto/ when run inside the monorepo
//
//   pnpm --filter protococktail update [-- --cellar 1057172481]

import { execFileSync } from 'node:child_process'
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const pkgRoot = resolve(here, '..')
const run = (script, args, options = {}) =>
	execFileSync(process.execPath, [join(here, script), ...args], { cwd: pkgRoot, ...options })

const cache = join(pkgRoot, 'node_modules', '.cache')
mkdirSync(cache, { recursive: true })
const workDir = mkdtempSync(join(cache, 'protococktail-update-'))
const schema = join(pkgRoot, 'WAProto.proto')
const dataDir = join(pkgRoot, 'data')
const extractedProto = join(workDir, 'WAProto.proto')
const stagedData = join(workDir, 'data')
const sourceArgs = process.argv.slice(2)

try {
	const extracted = run('extract.mjs', ['--allow-missing', ...sourceArgs, '--out', extractedProto], {
		stdio: ['ignore', 'pipe', 'inherit'],
		encoding: 'utf8'
	})
	const revision = Number(extracted.match(/^revision=(\d+)$/m)?.[1])
	if (!revision) throw new Error('extract.mjs did not report a revision')
	const missing = extracted.match(/^missing=(.+)$/m)?.[1]

	cpSync(dataDir, stagedData, { recursive: true })
	const extractedData = run('extract-data.mjs', [...sourceArgs, '--out-dir', stagedData], {
		stdio: ['ignore', 'pipe', 'inherit'],
		encoding: 'utf8'
	})
	const dataRevision = Number(extractedData.match(/^revision=(\d+)$/m)?.[1])
	if (dataRevision !== revision) {
		throw new Error(`the proto came from revision ${revision} but the data from ${dataRevision}; run again`)
	}

	let breaking = false
	try {
		run('breaking.mjs', ['--against', schema, '--proto', extractedProto, '--work-dir', join(workDir, 'breaking')], {
			stdio: ['ignore', 'inherit', 'inherit']
		})
	} catch (error) {
		// Exit 1 is a schema incompatibility. A missing buf or a crash aborts the update.
		if (error.status !== 1) throw error
		breaking = true
	}

	const changedData = extractedData.match(/^changed=([^\r\n]*)/m)?.[1] ?? ''
	const changedSchema = !readFileSync(schema).equals(readFileSync(extractedProto))
	const manifestPath = join(pkgRoot, 'package.json')
	const manifest = readFileSync(manifestPath, 'utf8')
	const { version } = JSON.parse(manifest)
	const [major, previousRevision, patch] = version.split('.').map(Number)
	let next = version
	if (breaking) next = `${major + 1}.${revision}.0`
	else if (previousRevision !== revision) next = `${major}.${revision}.0`
	else if (changedSchema || changedData) next = `${major}.${revision}.${patch + 1}`

	copyFileSync(extractedProto, schema)
	cpSync(stagedData, dataDir, { recursive: true })
	const metadata = { revision, waVersion: [2, 3000, revision] }
	writeFileSync(join(pkgRoot, 'metadata.json'), `${JSON.stringify(metadata, null, '\t')}\n`)
	run('generate.mjs', [], { stdio: 'inherit' })

	if (next !== version) {
		writeFileSync(manifestPath, manifest.replace(`"version": "${version}"`, `"version": "${next}"`))
	}

	const baileysCopy = resolve(pkgRoot, '..', 'baileys', 'WAProto', 'WAProto.proto')
	if (existsSync(dirname(baileysCopy))) copyFileSync(schema, baileysCopy)

	console.log(`version ${version} -> ${next}${breaking ? ' (breaking: new major)' : ''}`)
	console.log(`revision=${revision}`)
	console.log(`breaking=${breaking}`)
	if (missing) console.log(`missing=${missing}`)
	console.log(`data=${changedData || 'unchanged'}`)
} finally {
	rmSync(workDir, { recursive: true, force: true })
}
