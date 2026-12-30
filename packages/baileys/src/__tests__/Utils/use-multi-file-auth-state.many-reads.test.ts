import { jest } from '@jest/globals'
import * as fs from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'

// taken out before the mock, which would call itself otherwise
const { mkdir, mkdtemp, readdir, readFile: read, rename, rm, stat, unlink, writeFile } = fs
let open = 0
let mostOpen = 0
const readFile = async (...args: Parameters<typeof read>) => {
	mostOpen = Math.max(mostOpen, ++open)
	try {
		return await read(...args)
	} finally {
		open--
	}
}

jest.unstable_mockModule('fs/promises', () => ({
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rename,
	rm,
	stat,
	unlink,
	writeFile
}))
const { useMultiFileAuthState } = await import('../../Utils/use-multi-file-auth-state')

it('reads many keys without having too many files open at once', async () => {
	const folder = await mkdtemp(join(tmpdir(), 'baileys-many-'))
	try {
		const { state } = await useMultiFileAuthState(folder)
		const values = Object.fromEntries(Array.from({ length: 60 }, (_, id) => [id, Buffer.from([id])]))
		await state.keys.set({ session: values })
		const ids = Array.from({ length: 812 }, (_, id) => `${id}`)
		mostOpen = 0
		expect(await state.keys.get('session', ids)).toEqual(values)
		// a process can often open only 256
		expect(mostOpen).toBeLessThanOrEqual(64)
	} finally {
		await rm(folder, { recursive: true, force: true })
	}
})
