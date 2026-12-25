#!/usr/bin/env node
// Writes THIRD_PARTY_LICENSES.md: every Rust crate compiled into the WASM, with its declared
// license and the license texts it ships. The npm tarball carries this file because the WASM
// binary contains code from these crates (MIT, Apache-2.0, BSD-3-Clause and others).
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const metadata = JSON.parse(
	execFileSync('cargo', ['metadata', '--format-version', '1', '--filter-platform', 'wasm32-unknown-unknown'], {
		cwd: root,
		encoding: 'utf8',
		maxBuffer: 64 * 1024 * 1024
	})
)

// Only crates reachable through normal (non-dev, non-build) dependencies end up in the WASM.
const nodes = new Map(metadata.resolve.nodes.map(node => [node.id, node]))
const packages = new Map(metadata.packages.map(pkg => [pkg.id, pkg]))
const reachable = new Set()
const pending = [metadata.resolve.root]
while (pending.length) {
	const id = pending.pop()
	if (reachable.has(id)) continue
	reachable.add(id)
	for (const dep of nodes.get(id)?.deps ?? []) {
		if (dep.dep_kinds.some(kind => kind.kind === null)) pending.push(dep.pkg)
	}
}

reachable.delete(metadata.resolve.root)
// Proc-macro crates run inside the compiler and leave no code in the WASM.
const crates = [...reachable]
	.map(id => packages.get(id))
	.filter(pkg => !pkg.targets.some(target => target.kind.includes('proc-macro')))
	.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version))

const LICENSE_FILE = /^(licen[cs]e|copying|notice)/i
let out = '# Third-party licenses\n\nThe WebAssembly in this package is compiled from the Rust crates below.\n\n'
out += '| Crate | Version | License |\n|---|---|---|\n'
for (const crate of crates) out += `| ${crate.name} | ${crate.version} | ${crate.license ?? 'see below'} |\n`

// A crate's license files sit next to its Cargo.toml, or for workspace members (the wacore
// crates) at the workspace root, so walk up a few directories until some are found.
function licenseFiles(manifestPath) {
	let dir = dirname(manifestPath)
	for (let depth = 0; depth < 4 && existsSync(dir); depth++) {
		const files = readdirSync(dir)
			.filter(file => LICENSE_FILE.test(file) && statSync(join(dir, file)).isFile())
			.sort()
		if (files.length) return files.map(file => join(dir, file))
		const parent = dirname(dir)
		if (parent === dir) break
		dir = parent
	}

	return []
}

// Identical texts (most crates ship the same Apache-2.0 and MIT files) are printed once.
const texts = new Map()
const missing = []
const apacheOnly = []
for (const crate of crates) {
	const files = licenseFiles(crate.manifest_path)
	if (!files.length) (crate.license === 'Apache-2.0' ? apacheOnly : missing).push(`${crate.name} ${crate.version}`)
	for (const file of files) {
		const text = readFileSync(file, 'utf8').trim()
		if (!texts.has(text)) texts.set(text, [])
		texts.get(text).push(`${crate.name} ${crate.version}`)
	}
}

// The libcrux crates declare Apache-2.0 but ship no license file. The text is the same for every
// project, so take it from another crate. A copy that ends with the terms, or with the unfilled
// notice template, names no other owner. Other licenses carry the owner's own copyright line and
// cannot be borrowed.
if (apacheOnly.length) {
	const standard = [...texts].find(
		([text]) =>
			/^Apache License\s+Version 2\.0, January 2004/.test(text) &&
			/(END OF TERMS AND CONDITIONS|limitations under the License\.)$/.test(text) &&
			!/^\s*Copyright (\(c\) )?\d/im.test(text)
	)
	if (standard) standard[1].push(...apacheOnly)
	else missing.push(...apacheOnly)
}

for (const [text, owners] of texts) {
	out += `\n## ${[...new Set(owners)].join(', ')}\n\n\`\`\`\n${text}\n\`\`\`\n`
}

writeFileSync(join(root, 'THIRD_PARTY_LICENSES.md'), out)
console.log(`[baileys-core] THIRD_PARTY_LICENSES.md: ${crates.length} crates, ${texts.size} distinct license texts`)
if (missing.length) {
	console.error(`[baileys-core] no license text found for: ${missing.join('; ')}`)
	process.exitCode = 1
}
