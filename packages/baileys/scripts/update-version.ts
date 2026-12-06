#!/usr/bin/env node
/**
 * Script to update WhatsApp Web version across the codebase.
 * Fetches the latest version from web.whatsapp.com and updates:
 * - src/Defaults/baileys-version.json
 * - src/Defaults/index.ts
 * - src/Utils/generics.ts
 * - src/Defaults/{baileys-version.json,index.ts} at the repository root, which older
 *   releases download from master in fetchLatestBaileysVersion()
 *
 * Usage: pnpm --filter baileys update:version
 */

import { readFileSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)
const ROOT_DIR = join(__dirname, '..')
const REPO_ROOT = join(ROOT_DIR, '..', '..')

/**
 * Same request as fetchLatestWaWebVersion() in src/Utils/generics.ts. Kept separate so the script
 * does not load the library, which needs the built WASM core.
 */
async function fetchLatestWaWebVersion(): Promise<[number, number, number]> {
	const response = await fetch('https://web.whatsapp.com/sw.js', {
		headers: {
			'sec-fetch-site': 'none',
			'user-agent':
				'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
		}
	})
	if (!response.ok) {
		throw new Error(`Failed to fetch sw.js: ${response.status} ${response.statusText}`)
	}

	const match = (await response.text()).match(/\\?"client_revision\\?":\s*(\d+)/)
	if (!match?.[1]) {
		throw new Error('Could not find client revision in sw.js')
	}

	return [2, 3000, +match[1]]
}

function updateBaileysVersionJson(version: [number, number, number]): boolean {
	const filePath = join(ROOT_DIR, 'src/Defaults/baileys-version.json')
	const content = {
		version
	}

	try {
		const currentContent = readFileSync(filePath, 'utf-8')
		const currentVersion = JSON.parse(currentContent).version as number[]

		if (currentVersion[0] === version[0] && currentVersion[1] === version[1] && currentVersion[2] === version[2]) {
			console.log(`✓ baileys-version.json already up to date`)
			return false
		}

		writeFileSync(filePath, JSON.stringify(content) + '\n')
		console.log(`✓ Updated baileys-version.json: [${currentVersion.join(', ')}] → [${version.join(', ')}]`)
		return true
	} catch (error) {
		console.error(`✗ Failed to update baileys-version.json:`, error)
		throw error
	}
}

function updateGenerics(version: [number, number, number]): boolean {
	const filePath = join(ROOT_DIR, 'src/Utils/generics.ts')

	try {
		const content = readFileSync(filePath, 'utf-8')
		const versionRegex = /const baileysVersion = \[(\d+),\s*(\d+),\s*(\d+)\]/
		const match = content.match(versionRegex)

		if (!match) {
			throw new Error('Could not find baileysVersion declaration in generics.ts')
		}

		const currentVersion = [+match[1]!, +match[2]!, +match[3]!]

		if (currentVersion[0] === version[0] && currentVersion[1] === version[1] && currentVersion[2] === version[2]) {
			console.log(`✓ src/Utils/generics.ts already up to date`)
			return false
		}

		const newContent = content.replace(
			versionRegex,
			`const baileysVersion = [${version[0]}, ${version[1]}, ${version[2]}]`
		)

		writeFileSync(filePath, newContent)
		console.log(`✓ Updated src/Utils/generics.ts: [${currentVersion.join(', ')}] → [${version.join(', ')}]`)
		return true
	} catch (error) {
		console.error(`✗ Failed to update src/Utils/generics.ts:`, error)
		throw error
	}
}

function updateIndex(version: [number, number, number]): boolean {
	const filePath = join(ROOT_DIR, 'src/Defaults/index.ts')

	try {
		const content = readFileSync(filePath, 'utf-8')
		const versionRegex = /const version = \[(\d+),\s*(\d+),\s*(\d+)\]/
		const match = content.match(versionRegex)

		if (!match) {
			throw new Error('Could not find version declaration in index.ts')
		}

		const currentVersion = [+match[1]!, +match[2]!, +match[3]!]

		if (currentVersion[0] === version[0] && currentVersion[1] === version[1] && currentVersion[2] === version[2]) {
			console.log(`✓ src/Defaults/index.ts already up to date`)
			return false
		}

		const newContent = content.replace(versionRegex, `const version = [${version[0]}, ${version[1]}, ${version[2]}]`)

		writeFileSync(filePath, newContent)
		console.log(`✓ Updated src/Defaults/index.ts: [${currentVersion.join(', ')}] → [${version.join(', ')}]`)
		return true
	} catch (error) {
		console.error(`✗ Failed to update src/Defaults/index.ts:`, error)
		throw error
	}
}

/**
 * Baileys 6.x fetches src/Defaults/baileys-version.json from master, and 7.0.x to 7.1.0 fetch
 * src/Defaults/index.ts and parse its 7th line. Both paths are kept at the repository root.
 */
function updateLegacyFiles(version: [number, number, number]): boolean {
	const jsonPath = join(REPO_ROOT, 'src/Defaults/baileys-version.json')
	const indexPath = join(REPO_ROOT, 'src/Defaults/index.ts')
	const json = JSON.stringify({ version }) + '\n'
	const index = readFileSync(indexPath, 'utf-8')
	const lines = index.split('\n')
	if (!/^const version = \[\d+,\s*\d+,\s*\d+\]$/.test(lines[6] ?? '')) {
		throw new Error('src/Defaults/index.ts at the repository root must have the version on line 7')
	}

	lines[6] = `const version = [${version[0]}, ${version[1]}, ${version[2]}]`
	const nextIndex = lines.join('\n')
	const changed = readFileSync(jsonPath, 'utf-8') !== json || index !== nextIndex
	if (changed) {
		writeFileSync(jsonPath, json)
		writeFileSync(indexPath, nextIndex)
		console.log(`✓ Updated the legacy version files at the repository root`)
	} else {
		console.log(`✓ Legacy version files already up to date`)
	}

	return changed
}

async function main() {
	console.log('Fetching latest WhatsApp Web version...\n')

	const version = await fetchLatestWaWebVersion()
	const result = { version }

	console.log(`Latest version: [${version.join(', ')}]\n`)

	const updates = [
		updateBaileysVersionJson(result.version),
		updateGenerics(result.version),
		updateIndex(result.version),
		updateLegacyFiles(result.version)
	]

	const hasUpdates = updates.some(Boolean)

	console.log('')
	if (hasUpdates) {
		console.log('Version update complete!')
		// Set GitHub Actions output if running in CI
		if (process.env.GITHUB_OUTPUT) {
			const { appendFileSync } = await import('fs')
			appendFileSync(process.env.GITHUB_OUTPUT, `updated=true\n`)
			appendFileSync(process.env.GITHUB_OUTPUT, `version=${result.version.join('.')}\n`)
		}
	} else {
		console.log('All files are already up to date.')
		if (process.env.GITHUB_OUTPUT) {
			const { appendFileSync } = await import('fs')
			appendFileSync(process.env.GITHUB_OUTPUT, `updated=false\n`)
		}
	}
}

main().catch(error => {
	console.error('Fatal error:', error)
	process.exit(1)
})
