/**
 * A process of its own that opens an account and encrypts messages for a contact until it is killed, or until someone
 * else opens the account. It prints each message once it is saved, which is when a socket would send it.
 *
 * tsx sender.ts <'sqlite' | 'postgres'> <path or URL> <account ID> <contact>
 */
import { Pool } from 'pg'
import { openPostgresAuthStore, openSqliteAuthStore } from '../../Utils/open-auth-store'
import { silent } from '../TestUtils/auth-database'
import { baileysSide } from '../TestUtils/signal-side'

const [, , dialect, address, id, contact] = process.argv as [string, string, string, string, string, string]
const print = (line: object) => process.stdout.write(`${JSON.stringify(line)}\n`)

const store = await (dialect === 'postgres'
	? openPostgresAuthStore({ pool: new Pool({ connectionString: address }), logger: silent })
	: openSqliteAuthStore({ dbPath: address, logger: silent }))
const { state } = await store.account(id)
let isReplaced = false
const { encrypt } = baileysSide(
	state.creds,
	state.keys.claim!(() => (isReplaced = true))
)
for (let i = 0; ; i++) {
	try {
		print(await encrypt(contact, `${process.pid} ${i}`))
	} catch {
		print({ isReplaced })
		process.exit(0)
	}

	// lets the other process have the file
	await new Promise(resolve => setTimeout(resolve, 1))
}
