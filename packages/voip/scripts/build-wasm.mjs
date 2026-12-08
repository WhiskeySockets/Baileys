#!/usr/bin/env node
// Builds rust/ for wasm32 and generates the JS glue in pkg/. Needs the Rust toolchain from
// rust/rust-toolchain.toml and a wasm-bindgen CLI matching rust/Cargo.lock (on PATH or WASM_BINDGEN).
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const crate = resolve(root, 'rust')

function run(cmd, args, cwd) {
	console.log(`$ ${cmd} ${args.join(' ')}`)
	const result = spawnSync(cmd, args, { cwd, stdio: 'inherit' })
	if (result.status !== 0) process.exit(result.status ?? 1)
}

run('cargo', ['build', '--release'], crate)

const metadata = JSON.parse(
	spawnSync('cargo', ['metadata', '--format-version', '1', '--no-deps'], { cwd: crate, encoding: 'utf8' }).stdout
)
const wasm = resolve(metadata.target_directory, 'wasm32-unknown-unknown/release/baileys_voip.wasm')
const wanted = readFileSync(resolve(crate, 'Cargo.lock'), 'utf8').match(/name = "wasm-bindgen"\nversion = "([^"]+)"/)?.[1]
const bindgen = process.env.WASM_BINDGEN ?? 'wasm-bindgen'
const version = spawnSync(bindgen, ['--version'], { encoding: 'utf8' }).stdout?.trim() ?? ''
if (!wanted || !version.endsWith(wanted)) {
	console.error(`wasm-bindgen ${wanted} is required (found "${version}"). Install it with:`)
	console.error(`  cargo install wasm-bindgen-cli --version ${wanted} --locked`)
	process.exit(1)
}

run(bindgen, ['--target', 'web', '--out-dir', resolve(root, 'pkg'), '--out-name', 'baileys_voip', wasm], root)

const opt = spawnSync('wasm-opt', ['--version'], { encoding: 'utf8' })
if (opt.status === 0) {
	const file = resolve(root, 'pkg/baileys_voip_bg.wasm')
	run('wasm-opt', ['-Oz', '--enable-simd', '--enable-bulk-memory', '--enable-nontrapping-float-to-int', '--enable-sign-ext', '--strip-debug', file, '-o', file], root)
} else {
	console.warn('wasm-opt not found; pkg/baileys_voip_bg.wasm is unoptimized')
}
