/**
 * A process of its own that counts up in an account, and saves each number in two records at once. It takes the account
 * back whenever another process has it. It prints each number that is saved.
 *
 * tsx counter.ts <'sqlite' | 'postgres'> <path or URL> <account ID>
 */
import { writeSync } from 'fs'
import { DisconnectReason } from '../../Types'
import { delay } from '../../Utils/generics'
import { openWithHook } from './auth-database'

const [, , dialect, address, id] = process.argv
const store = await openWithHook(dialect!, address!, () => {})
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
		}
	} catch (error) {
		const { output } = error as { output?: { statusCode: number } }
		if (output?.statusCode !== DisconnectReason.connectionReplaced) throw error
		await delay(Math.random() * 30)
	}
}
