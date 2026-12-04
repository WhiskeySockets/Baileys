#!/usr/bin/env node
// Checks that every place naming the WhatsApp Web revision agrees:
//   package.json version  <major>.<revision>.<patch>
//   metadata.json         { revision, waVersion: [2, 3000, revision] }
//   WAProto.proto header  /// WhatsApp Version: 2.3000.<revision>
//   index.js exports      revision, waVersion
//   packages/baileys/WAProto/WAProto.proto (inside the monorepo) is a byte-identical copy
// With --tag <git tag>, also checks the tag is protococktail@<package.json version>.

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { fileURLToPath, pathToFileURL } from 'node:url'

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export const checkVersion = async ({ tag } = {}) => {
	const errors = []
	const { version } = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8'))
	const metadata = JSON.parse(readFileSync(join(pkgRoot, 'metadata.json'), 'utf8'))
	const proto = readFileSync(join(pkgRoot, 'WAProto.proto'), 'utf8')

	const match = /^([1-9]\d*)\.(\d+)\.(\d+)$/.exec(version)
	if (!match) {
		errors.push(`package.json version ${version} is not <major>.<revision>.<patch> (major >= 1, no prerelease tag)`)
	} else if (Number(match[2]) !== metadata.revision) {
		errors.push(`package.json version ${version} names revision ${match[2]}, metadata.json says ${metadata.revision}`)
	}

	if (!Number.isSafeInteger(metadata.revision) || metadata.revision <= 0) {
		errors.push(`metadata.json revision ${metadata.revision} is not a positive integer`)
	}

	if (JSON.stringify(metadata.waVersion) !== JSON.stringify([2, 3000, metadata.revision])) {
		errors.push(`metadata.json waVersion ${JSON.stringify(metadata.waVersion)} is not [2, 3000, ${metadata.revision}]`)
	}

	const header = /^\/\/\/ WhatsApp Version: 2\.3000\.(\d+)$/m.exec(proto)?.[1]
	if (Number(header) !== metadata.revision) {
		errors.push(`WAProto.proto header says revision ${header}, metadata.json says ${metadata.revision}`)
	}

	const mod = await import(pathToFileURL(join(pkgRoot, 'index.js')).href)
	if (mod.revision !== metadata.revision) {
		errors.push(`index.js exports revision ${mod.revision}, metadata.json says ${metadata.revision}; run generate`)
	}

	if (JSON.stringify(mod.waVersion) !== JSON.stringify(metadata.waVersion)) {
		errors.push(`index.js exports waVersion ${JSON.stringify(mod.waVersion)}; run generate`)
	}

	const baileysCopy = resolve(pkgRoot, '..', 'baileys', 'WAProto', 'WAProto.proto')
	if (existsSync(baileysCopy) && readFileSync(baileysCopy, 'utf8') !== proto) {
		errors.push(`${baileysCopy} differs from WAProto.proto; copy it over`)
	}

	if (tag !== undefined && tag !== `protococktail@${version}`) {
		errors.push(`tag ${tag} does not match protococktail@${version}`)
	}

	return { version, revision: metadata.revision, errors }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const { values } = parseArgs({ options: { tag: { type: 'string' } } })
	const { version, revision, errors } = await checkVersion(values)
	if (errors.length) {
		for (const e of errors) console.error(`error: ${e}`)
		process.exit(1)
	}

	console.log(`protococktail ${version}: revision ${revision} is consistent`)
}
