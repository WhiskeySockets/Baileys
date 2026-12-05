#!/usr/bin/env node
// One command to move protococktail to a new WhatsApp Web revision:
//   1. extract WAProto.proto and the data sets in data/ (live client, or --cellar <dir|revision>)
//   2. write metadata.json and regenerate index.js / index.d.ts
//   3. run `buf breaking` against the previous WAProto.proto and set the version:
//        breaking changes         -> <major + 1>.<revision>.0 (Baileys stays on ^<major> until a
//                                    Baileys patch adapts to the change and moves to the new major)
//        new revision, compatible -> <major>.<revision>.0
//        same revision            -> unchanged (bump the patch by hand for our own fixes)
//   4. copy WAProto.proto to packages/baileys/WAProto/ when run inside the monorepo
//
//   pnpm --filter protococktail update [-- --cellar 1057172481]

import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const pkgRoot = resolve(here, '..')
const run = (script, args, options = {}) =>
	execFileSync(process.execPath, [join(here, script), ...args], { cwd: pkgRoot, ...options })

// Keep the current schema to compare the new extraction against.
const workDir = join(pkgRoot, 'node_modules', '.cache', 'protococktail-update')
mkdirSync(workDir, { recursive: true })
const previousProto = join(workDir, 'previous-WAProto.proto')
copyFileSync(join(pkgRoot, 'WAProto.proto'), previousProto)

const extracted = run('extract.mjs', ['--allow-missing', ...process.argv.slice(2)], {
	stdio: ['ignore', 'pipe', 'inherit'],
	encoding: 'utf8'
})
const revision = Number(extracted.match(/^revision=(\d+)$/m)?.[1])
if (!revision) throw new Error('extract.mjs did not report a revision')
const missing = extracted.match(/^missing=(.+)$/m)?.[1]

const metadata = { revision, waVersion: [2, 3000, revision] }
writeFileSync(
	join(pkgRoot, 'metadata.json'),
	`{\n\t"revision": ${revision},\n\t"waVersion": [${metadata.waVersion.join(', ')}]\n}\n`
)

run('generate.mjs', [], { stdio: 'inherit' })

let breaking = false
try {
	run('breaking.mjs', ['--against', previousProto], { stdio: ['ignore', 'inherit', 'inherit'] })
} catch (error) {
	// breaking.mjs exits 1 for breaking changes; anything else (buf missing, a crash) is a failure.
	if (error.status !== 1) throw error
	breaking = true
}

const manifestPath = join(pkgRoot, 'package.json')
const manifest = readFileSync(manifestPath, 'utf8')
const { version } = JSON.parse(manifest)
const [major, minor] = version.split('.').map(Number)
let next = version
if (breaking) next = `${major + 1}.${revision}.0`
else if (minor !== revision) next = `${major}.${revision}.0`
if (next !== version) {
	writeFileSync(manifestPath, manifest.replace(`"version": "${version}"`, `"version": "${next}"`))
}

console.log(`version ${version} -> ${next}${breaking ? ' (breaking: new major)' : ''}`)
// Machine-readable lines for the update workflow.
console.log(`breaking=${breaking}`)
if (missing) console.log(`missing=${missing}`)

const baileysCopy = resolve(pkgRoot, '..', 'baileys', 'WAProto', 'WAProto.proto')
if (existsSync(dirname(baileysCopy))) {
	copyFileSync(join(pkgRoot, 'WAProto.proto'), baileysCopy)
	console.log(`copied WAProto.proto to ${baileysCopy}`)
}

// The data sets (binary dictionary, AB props, WAM, MEX, media). From the live client the wam and mex
// sets are partial and get merged; see extract-data.mjs.
const extractedData = run('extract-data.mjs', process.argv.slice(2), {
	stdio: ['ignore', 'pipe', 'inherit'],
	encoding: 'utf8'
})
const dataRevision = Number(extractedData.match(/^revision=(\d+)$/m)?.[1])
if (dataRevision !== revision) {
	// WhatsApp Web deployed between the two downloads. Rerunning picks up the same revision for both.
	throw new Error(`the proto came from revision ${revision} but the data from ${dataRevision}; run again`)
}

const changedData = extractedData.match(/^changed=(.*)$/m)?.[1] ?? ''
console.log(`data=${changedData || 'unchanged'}`)

console.log(
	breaking
		? `Next: review the breaking changes; Baileys keeps ^${major} until a Baileys patch adapts and moves to ^${major + 1}.`
		: 'Next: run the Baileys tests and the API gate.'
)
