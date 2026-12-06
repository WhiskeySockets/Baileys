#!/usr/bin/env node
// Moves protococktail to <major + 1>.<revision>.0. The update workflow runs this only when
// scripts/gate.sh fails, meaning Baileys no longer builds or passes against the new schema.

import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const manifestPath = join(resolve(dirname(fileURLToPath(import.meta.url)), '..'), 'package.json')
const manifest = readFileSync(manifestPath, 'utf8')
const { version } = JSON.parse(manifest)
const [major, revision] = version.split('.').map(Number)
const next = `${major + 1}.${revision}.0`
writeFileSync(manifestPath, manifest.replace(`"version": "${version}"`, `"version": "${next}"`))
console.log(`version ${version} -> ${next}`)
