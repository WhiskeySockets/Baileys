/** Shared SQLite files on file systems that give no file numbers, or the same one to every file. */
import { jest } from '@jest/globals'
import * as realFs from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

let number = 0n
jest.unstable_mockModule('fs', () => ({
	...realFs,
	statSync: (path: string) => (realFs.existsSync(path) ? { dev: 1n, ino: number, nlink: 1n } : undefined)
}))

const { useSqliteAuthState } = await import('../../Utils/use-sqlite-auth-state')

describe.each([
	['no', 0n],
	['the same', 5n]
])('a file system with %s file number', (_, value) => {
	it('tells shared files apart by their path', async () => {
		number = value
		const dir = realFs.mkdtempSync(join(tmpdir(), 'baileys-sqlite-numbers-'))
		const open = (name: string) => useSqliteAuthState({ dbPath: join(dir, name), accountId: 'a' })
		try {
			const [one, two, sameAsOne] = [await open('1.db'), await open('2.db'), await open('1.db')]
			await one.state.keys.set({ session: { p: Buffer.from([1]) } })
			expect(Object.keys(await sameAsOne.state.keys.get('session', ['p']))).toEqual(['p'])
			expect(await two.state.keys.get('session', ['p'])).toEqual({})
			for (const store of [one, two, sameAsOne]) store.close()
		} finally {
			realFs.rmSync(dir, { recursive: true, force: true })
		}
	})
})
