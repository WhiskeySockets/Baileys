#!/usr/bin/env node
// Runs `buf breaking` on WAProto.proto against an older copy, failing on removed, renumbered or
// retyped fields, removed messages/enums and removed enum values (buf's PACKAGE rules: all of
// WAProto lives in one package, and protobufjs exposes every type, field and enum value by name).
//
// The extracted file is not valid strict proto3: some WhatsApp enums do not start at zero.
// Both sides are therefore rewritten as proto2 first (every field outside a oneof or map gets an
// explicit `optional`). Names, numbers, types and cardinality are unchanged by that rewrite.
// Presence changes (implicit to `optional` and back) are not visible here; the Baileys API gate
// catches them through the generated types and prototype defaults.
//
//   node scripts/breaking.mjs --against <path to .proto | npm spec, e.g. protococktail@latest>
//                             [--proto WAProto.proto] [--work-dir dir]

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const pkgRoot = resolve(here, '..')

const BUF_CONFIG = 'version: v2\nbreaking:\n  use:\n    - PACKAGE\n'

export const toProto2 = source => {
	const stack = []
	const out = []
	for (const line of source.split('\n')) {
		const trimmed = line.trim()
		if (/^syntax\s*=\s*"proto3";$/.test(trimmed)) {
			out.push('syntax = "proto2";')
			continue
		}

		const block = trimmed.match(/^(message|enum|oneof)\s+\w+\s*\{$/)
		if (block) {
			stack.push(block[1])
			out.push(line)
			continue
		}

		if (trimmed === '}') {
			stack.pop()
			out.push(line)
			continue
		}

		if (
			stack.at(-1) === 'message' &&
			/^[\w.]+\s+\w+\s*=\s*\d+/.test(trimmed) &&
			!/^(optional|repeated|required)\s/.test(trimmed)
		) {
			out.push(line.replace(trimmed, `optional ${trimmed}`))
			continue
		}

		out.push(line.replace(/^(\s*)required\s/, '$1optional '))
	}

	return out.join('\n')
}

export const readPackedProto = (archive, spec, gitDir = pkgRoot) => {
	try {
		return execFileSync('tar', ['-xzOf', archive, 'package/WAProto.proto'], {
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'pipe']
		})
	} catch {
		// Older tarballs shipped the schema. Runtime-only releases keep it in their Git tag.
		const { version } = JSON.parse(
			execFileSync('tar', ['-xzOf', archive, 'package/package.json'], { encoding: 'utf8' })
		)
		const tag = `protococktail@${version}`
		try {
			return execFileSync('git', ['show', `refs/tags/${tag}:packages/proto/WAProto.proto`], {
				cwd: gitDir,
				encoding: 'utf8',
				stdio: ['ignore', 'pipe', 'pipe']
			})
		} catch (error) {
			throw new Error(`Schema for ${spec} is unavailable. Fetch the ${tag} Git tag or pass a local .proto file.`, {
				cause: error
			})
		}
	}
}

const fetchPublishedProto = (spec, dir) => {
	mkdirSync(dir, { recursive: true })
	const name = execFileSync('npm', ['pack', spec, '--silent', '--pack-destination', dir], { encoding: 'utf8' })
		.trim()
		.split('\n')
		.at(-1)
	return readPackedProto(join(dir, name), spec)
}

const main = () => {
	const { values: args } = parseArgs({
		options: {
			against: { type: 'string' },
			proto: { type: 'string', default: join(pkgRoot, 'WAProto.proto') },
			'work-dir': { type: 'string', default: join(pkgRoot, 'node_modules', '.cache', 'protococktail-breaking') }
		}
	})
	if (!args.against) {
		console.error('usage: breaking.mjs --against <path to .proto | npm spec>')
		process.exit(2)
	}

	const workDir = resolve(args['work-dir'])
	rmSync(workDir, { recursive: true, force: true })

	const against = existsSync(args.against)
		? readFileSync(args.against, 'utf8')
		: fetchPublishedProto(args.against, join(workDir, 'pack'))

	for (const [side, source] of [
		['old', against],
		['new', readFileSync(args.proto, 'utf8')]
	]) {
		mkdirSync(join(workDir, side), { recursive: true })
		writeFileSync(join(workDir, side, 'buf.yaml'), BUF_CONFIG)
		writeFileSync(join(workDir, side, 'WAProto.proto'), toProto2(source))
	}

	try {
		execFileSync('buf', ['breaking', join(workDir, 'new'), '--against', join(workDir, 'old')], {
			stdio: 'inherit',
			cwd: workDir
		})
	} catch (error) {
		if (error.code === 'ENOENT') {
			console.error('buf is not installed: https://buf.build/docs/installation')
			process.exit(2)
		}

		console.error(`\nWAProto.proto has breaking changes against ${args.against}.`)
		process.exit(1)
	}

	console.log(`No breaking changes against ${args.against}.`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main()
}
