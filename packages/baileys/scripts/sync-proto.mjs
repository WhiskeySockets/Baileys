#!/usr/bin/env node
// WAProto/WAProto.proto is a copy of the schema shipped by protococktail, kept for consumers who
// read it from the baileys package. Refresh it from the installed protococktail before packing.
import { copyFileSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const source = createRequire(join(pkgRoot, 'package.json')).resolve('protococktail/WAProto.proto')
const target = join(pkgRoot, 'WAProto', 'WAProto.proto')

if (readFileSync(source, 'utf8') !== readFileSync(target, 'utf8')) {
	copyFileSync(source, target)
	console.log(`Updated WAProto/WAProto.proto from ${source}`)
}
