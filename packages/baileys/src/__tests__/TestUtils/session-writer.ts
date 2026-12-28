/**
 * A process of its own that takes over an account and saves a session record.
 *
 * tsx session-writer.ts <'sqlite' | 'postgres'> <path or URL> <account ID> <session ID> <record as base64>
 */
import { openWithHook } from './auth-database'

const [, , dialect, address, id, sessionId, record] = process.argv
const store = await openWithHook(dialect!, address!, () => {})
const { keys } = (await store.account(id!)).state
await keys.set({ session: { [sessionId!]: Buffer.from(record!, 'base64') } })
process.exit(0)
