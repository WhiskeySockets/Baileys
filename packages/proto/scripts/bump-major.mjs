#!/usr/bin/env node
// Moves protococktail to <major + 1>.<revision>.0. The update workflow runs this only when
// the Baileys type check in scripts/gate.sh fails: WhatsApp removed or renamed something it uses.
// A major may drop types, so the types kept from earlier revisions (scripts/carry-forward.mjs)
// are removed and the bindings regenerated.

import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { joinTopLevel, splitTopLevel } from './carry-forward.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const pkgRoot = resolve(here, '..')

const schemaPath = join(pkgRoot, 'WAProto.proto')
const { header, blocks } = splitTopLevel(readFileSync(schemaPath, 'utf8'))
const dropped = [...blocks].filter(([, block]) => block.since).map(([name]) => name)
if (dropped.length) {
	writeFileSync(schemaPath, joinTopLevel(header, [...blocks.values()].filter(block => !block.since)))
	execFileSync(process.execPath, [join(here, 'generate.mjs')], { cwd: pkgRoot, stdio: 'inherit' })
	console.log(`dropped=${dropped.join(',')}`)
}

const manifestPath = join(pkgRoot, 'package.json')
const manifest = readFileSync(manifestPath, 'utf8')
const { version } = JSON.parse(manifest)
const [major, revision] = version.split('.').map(Number)
const next = `${major + 1}.${revision}.0`
writeFileSync(manifestPath, manifest.replace(`"version": "${version}"`, `"version": "${next}"`))
console.log(`version ${version} -> ${next}`)
