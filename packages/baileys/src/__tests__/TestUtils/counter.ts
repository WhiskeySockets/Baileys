/**
 * A process of its own that counts up in an account, and saves each number in two records at once. It takes the account
 * back whenever another process has it, and tries again when the file was locked for too long. It prints each number that
 * is saved.
 *
 * tsx counter.ts <'sqlite' | 'postgres'> <path or URL> <account ID>
 */
import { writeSync } from 'fs'
import { DisconnectReason } from '../../Types'
import { delay } from '../../Utils/generics'
import { hasSqliteCode } from '../../Utils/sqlite-errors'
import { openWithHook } from './auth-database'

const [, , dialect, address, id] = process.argv
const isLocked = (error: unknown) => hasSqliteCode(error, { SQLITE_BUSY: 5 })
const open = (): ReturnType<typeof openWithHook> =>
	openWithHook(dialect!, address!, () => {}).catch(error => {
		if (isLocked(error)) return open()
		throw error
	})
const store = await open()
for (;;) {
	try {
		const { keys } = (await store.account(id!)).state
		for (;;) {
			const { counter } = await keys.get('device-list', ['counter'])
			const next = Number(counter?.[0] ?? 0) + 1
			const identity = Buffer.alloc(32)
			identity.writeUInt32BE(next)
			await Promise.all([
				keys.set({ 'device-list': { counter: [String(next)] } }),
				keys.set({ 'identity-key': { '1.0': identity } })
			])
			writeSync(1, `${next}\n`)
			// SQLite's lock has no queue, so without a pause the other process may never get it
			await delay(5)
		}
	} catch (error) {
		const { output } = error as { output?: { statusCode: number } }
		if (output?.statusCode !== DisconnectReason.connectionReplaced && !isLocked(error)) throw error
		await delay(Math.random() * 30)
	}
}
