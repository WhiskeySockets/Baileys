import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { proto } from 'protococktail'
import type { AuthenticationState } from '../../Types'
import { useMultiFileAuthState } from '../../Utils/use-multi-file-auth-state'
import { useSqliteAuthState } from '../../Utils/use-sqlite-auth-state'

type Opened = { state: AuthenticationState; saveCreds: () => unknown; close?: () => unknown }

describe('an unfinished history chunk in the credentials', () => {
	let folder: string
	beforeEach(async () => {
		folder = await mkdtemp(join(tmpdir(), 'pending-history-'))
	})
	afterEach(() => rm(folder, { recursive: true, force: true }))

	it.each<[string, () => Promise<Opened>]>([
		['useMultiFileAuthState', async () => useMultiFileAuthState(folder)],
		['useSqliteAuthState', async () => useSqliteAuthState({ dbPath: join(folder, 'auth.db') })]
	])('comes back from %s with the same bytes', async (_, open) => {
		const mediaKey = Buffer.from(Array.from({ length: 32 }, (_, i) => 255 - i))
		const notification = Buffer.from(
			proto.Message.HistorySyncNotification.encode({ mediaKey, fileLength: 5_000_000_000, directPath: '/a' }).finish()
		)
		const entry = {
			key: { remoteJid: '9990001@lid', fromMe: true, id: 'HISTORY' },
			messageTimestamp: 1700000000,
			notification,
			starts: 1
		}
		const first = await open()
		expect(first.state.creds.pendingHistoryMessages).toBeUndefined()
		first.state.creds.pendingHistoryMessages = [entry]
		await first.saveCreds()
		await first.close?.()

		const next = await open()
		const [loaded] = next.state.creds.pendingHistoryMessages!
		expect(loaded).toEqual(entry)
		const decoded = proto.Message.HistorySyncNotification.decode(loaded!.notification)
		expect(Buffer.from(decoded.mediaKey!)).toEqual(mediaKey)
		expect(Number(decoded.fileLength)).toBe(5_000_000_000)
		await next.close?.()
	})
})
