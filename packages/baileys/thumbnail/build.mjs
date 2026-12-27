// Builds jpeg-thumbnail.wasm with cargo: `node build.mjs`, or `node build.mjs <file>` to write it somewhere else.
//
// Cargo orders the parts of a file by names that depend on the kind of machine, so a Mac gets other bytes than Linux. The
// committed file is the one that CI builds on Linux x86-64 (.github/workflows/thumbnail-build.yml).
import { execFileSync } from 'node:child_process'
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(fileURLToPath(import.meta.url))
const TARGET = 'wasm32-unknown-unknown'
const cargoHome = process.env.CARGO_HOME ?? join(homedir(), '.cargo')
const cargo = (args, options) => execFileSync('cargo', args, { cwd: root, encoding: 'utf8', ...options })

cargo(['build', '--release', '--locked', '--target', TARGET], {
	stdio: 'inherit',
	env: {
		...process.env,
		CARGO_ENCODED_RUSTFLAGS: [
			// messages of the compiled code name source files, which must not say whose machine built it
			`--remap-path-prefix=${cargoHome}=/cargo`,
			`--remap-path-prefix=${root}=/thumbnail`,
			// 256 MB is the most that a file can make it use
			'-Clink-arg=--max-memory=268435456'
		].join('\x1f')
	}
})
const { target_directory: target } = JSON.parse(cargo(['metadata', '--format-version', '1', '--no-deps', '--locked']))
const out = process.argv[2] ?? join(root, 'jpeg-thumbnail.wasm')
writeFileSync(out, readFileSync(join(target, TARGET, 'release/jpeg_thumbnail.wasm')))
console.log(`${out}: ${statSync(out).size} bytes`)
