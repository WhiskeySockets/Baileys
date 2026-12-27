/**
 * A process of its own that opens an account and reads one message. It kills itself after some statement of that, which
 * it prints first. If it is done before, it prints an empty object.
 *
 * tsx receiver.ts <'sqlite' | 'postgres'> <path or URL> <account ID> <contact> <message as JSON> <statements>
 */
import { writeSync } from 'fs'
import { baileysSide } from '../TestUtils/signal-side'
import { openWithHook } from '../TestUtils/whatsmeow-database'

const [, , dialect, address, id, contact, message, statements] = process.argv
// nothing may be left in a buffer
const print = (line: object) => writeSync(1, `${JSON.stringify(line)}\n`)

let left = Infinity
const store = await openWithHook(dialect!, address!, (statement, when) => {
	if (when === 'before' || --left > 0) return
	print({ statement })
	process.kill(process.pid, 'SIGKILL')
})
const { state } = await store.account(id!)
const { decrypt } = baileysSide(
	state.creds,
	state.keys.claim!(() => {})
)
left = Number(statements)
await decrypt(contact!, JSON.parse(message!))
left = Infinity
print({})
process.exit(0)
