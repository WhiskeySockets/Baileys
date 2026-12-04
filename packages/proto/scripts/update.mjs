#!/usr/bin/env node
// One command to move protococktail to a new WhatsApp Web revision:
//   1. extract WAProto.proto (live client, or --cellar <dir|revision>)
//   2. write metadata.json and set the package version to <major>.<revision>.0
//      (same revision as before: the version is left alone, bump the patch by hand)
//   3. regenerate index.js / index.d.ts
//   4. copy WAProto.proto to packages/baileys/WAProto/ when run inside the monorepo
//
//   pnpm --filter protococktail update [-- --cellar 1057172481]

import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const pkgRoot = resolve(here, '..')
const run = (script, args, options = {}) =>
	execFileSync(process.execPath, [join(here, script), ...args], { cwd: pkgRoot, ...options })

const extracted = run('extract.mjs', process.argv.slice(2), { stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8' })
const revision = Number(extracted.match(/^revision=(\d+)$/m)?.[1])
if (!revision) throw new Error('extract.mjs did not report a revision')

const metadata = { revision, waVersion: [2, 3000, revision] }
writeFileSync(
	join(pkgRoot, 'metadata.json'),
	`{\n\t"revision": ${revision},\n\t"waVersion": [${metadata.waVersion.join(', ')}]\n}\n`
)

const manifestPath = join(pkgRoot, 'package.json')
const manifest = readFileSync(manifestPath, 'utf8')
const { version } = JSON.parse(manifest)
const [major, minor] = version.split('.').map(Number)
if (minor !== revision) {
	const next = `${major}.${revision}.0`
	writeFileSync(manifestPath, manifest.replace(`"version": "${version}"`, `"version": "${next}"`))
	console.log(`version ${version} -> ${next}`)
} else {
	console.log(`revision ${revision} unchanged, version stays ${version}`)
}

run('generate.mjs', [], { stdio: 'inherit' })

const baileysCopy = resolve(pkgRoot, '..', 'baileys', 'WAProto', 'WAProto.proto')
if (existsSync(dirname(baileysCopy))) {
	copyFileSync(join(pkgRoot, 'WAProto.proto'), baileysCopy)
	console.log(`copied WAProto.proto to ${baileysCopy}`)
}

console.log('Next: node scripts/breaking.mjs --against protococktail@latest, then run the Baileys tests and API gate.')
