import { readFileSync } from 'fs'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'

// Older releases download these files from master in fetchLatestBaileysVersion(). If they go
// missing or fall behind, those installs connect with an outdated WhatsApp Web version.
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..')
const read = (path: string) => readFileSync(join(repoRoot, path), 'utf8')
const current = JSON.parse(read('packages/baileys/src/Defaults/baileys-version.json')).version

describe('version files read by older releases', () => {
	it('serves the current version to Baileys 6.x as JSON', () => {
		expect(JSON.parse(read('src/Defaults/baileys-version.json')).version).toEqual(current)
	})

	it('serves the current version to Baileys 7.0.x and 7.1.0 on line 7 of index.ts', () => {
		const line = read('src/Defaults/index.ts').split('\n')[6]!
		const match = line.match(/const version = \[(\d+),\s*(\d+),\s*(\d+)\]/)
		expect(match?.slice(1, 4).map(Number)).toEqual(current)
	})
})
