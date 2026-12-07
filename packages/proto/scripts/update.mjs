#!/usr/bin/env node
// One command to move protococktail to a new WhatsApp Web revision:
//   1. extract WAProto.proto and the data sets in data/ (live client, or --cellar <dir|revision>)
//   2. write metadata.json and regenerate index.js / index.d.ts
//   3. run `buf breaking` against the previous WAProto.proto and report the findings, then set the
//      version:
//        new revision           -> <major>.<revision>.0
//        same revision, changed -> <major>.<revision>.<patch + 1>
//
// `buf breaking` findings never change the major here. The major goes up only when Baileys fails
// against the new schema (scripts/gate.sh), and then scripts/bump-major.mjs sets it.
//
//   pnpm --filter protococktail run update [-- --cellar 1057172481]

import { execFileSync } from 'node:child_process'
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { carryForward } from './carry-forward.mjs'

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

	// Never drop a top-level type within a major: lazy-loaded modules and types WhatsApp deleted keep
	// their last known definition, so existing consumers keep decoding them.
	const { schema: kept, kept: keptNames } = carryForward(
		readFileSync(schema, 'utf8'),
		readFileSync(extractedProto, 'utf8'),
		revision
	)
	writeFileSync(extractedProto, kept)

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
	if (previousRevision !== revision) next = `${major}.${revision}.0`
	else if (changedSchema || changedData) next = `${major}.${revision}.${patch + 1}`

	copyFileSync(extractedProto, schema)
	cpSync(stagedData, dataDir, { recursive: true })
	const metadata = { revision, waVersion: [2, 3000, revision] }
	writeFileSync(join(pkgRoot, 'metadata.json'), `${JSON.stringify(metadata, null, '\t')}\n`)
	run('generate.mjs', [], { stdio: 'inherit' })

	if (next !== version) {
		writeFileSync(manifestPath, manifest.replace(`"version": "${version}"`, `"version": "${next}"`))
	}

	console.log(`version ${version} -> ${next}${breaking ? ' (buf breaking reported findings)' : ''}`)
	console.log(`revision=${revision}`)
	console.log(`breaking=${breaking}`)
	if (missing) console.log(`missing=${missing}`)
	if (keptNames.length) console.log(`kept=${keptNames.join(',')}`)
	console.log(`data=${changedData || 'unchanged'}`)
} finally {
	rmSync(workDir, { recursive: true, force: true })
}
