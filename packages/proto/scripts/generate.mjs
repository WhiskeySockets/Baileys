#!/usr/bin/env node
// Generates index.js and index.d.ts from WAProto.proto with protobufjs-cli, post-processes
// index.js (fix-imports.mjs) and appends the revision exports read from metadata.json.
// Replaces packages/baileys/WAProto/GenerateStatics.sh.

import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const pkgRoot = resolve(here, '..')
const require = createRequire(import.meta.url)
const cliRoot = dirname(require.resolve('protobufjs-cli/package.json'))
const pbjs = join(cliRoot, 'bin', 'pbjs')
const pbts = join(cliRoot, 'bin', 'pbts')

const proto = join(pkgRoot, 'WAProto.proto')
const indexJs = join(pkgRoot, 'index.js')
const indexDts = join(pkgRoot, 'index.d.ts')

const node = (script, args, options = {}) =>
	execFileSync(process.execPath, [script, ...args], { cwd: pkgRoot, maxBuffer: 1 << 30, ...options })

const staticArgs = ['-t', 'static-module', '--no-beautify', '-w', 'es6', '--no-bundle', '--no-delimited', '--no-verify']

node(pbjs, [...staticArgs, '--no-comments', '-o', indexJs, proto], { stdio: 'inherit' })
// pbts reads the JSDoc that pbjs emits, so this pass keeps comments and pipes them through.
const annotated = node(pbjs, [...staticArgs, proto])
node(pbts, ['--no-comments', '-o', indexDts, '-'], { input: annotated, stdio: ['pipe', 'inherit', 'inherit'] })
node(join(here, 'fix-imports.mjs'), [indexJs], { stdio: 'inherit' })

const { revision, waVersion } = JSON.parse(readFileSync(join(pkgRoot, 'metadata.json'), 'utf8'))
const versionLiteral = `[${waVersion.join(', ')}]`

writeFileSync(
	indexJs,
	readFileSync(indexJs, 'utf8') +
		'\n/** WhatsApp Web client revision this schema was extracted from. */\n' +
		`export const revision = ${revision};\n\n` +
		'/** WhatsApp Web version of that revision, in the `[2, 3000, revision]` form Baileys uses. */\n' +
		`export const waVersion = ${versionLiteral};\n`
)
writeFileSync(
	indexDts,
	readFileSync(indexDts, 'utf8') +
		'\n/** WhatsApp Web client revision this schema was extracted from. */\n' +
		'export declare const revision: number;\n\n' +
		'/** WhatsApp Web version of that revision, in the `[2, 3000, revision]` form Baileys uses. */\n' +
		'export declare const waVersion: [number, number, number];\n'
)

console.log(`Generated index.js and index.d.ts for revision ${revision}`)
