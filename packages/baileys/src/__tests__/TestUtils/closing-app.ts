/** An app that stops while Postgres stays away, and only logs the error of `close()`. Nothing may keep it running. */
import { Pool } from 'pg'
import { openPostgresAuthStore } from '../../Utils/open-auth-store'
import { silent } from './auth-database'

const [, , connectionString, id] = process.argv as [string, string, string, string]
const pool = new Pool({ connectionString })
let isAway = false
const store = await openPostgresAuthStore({
	pool: {
		connect: async () => {
			if (isAway) throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })
			return pool.connect()
		}
	},
	logger: silent
})
const { state, saveCreds, close } = await store.account(id)
isAway = true
state.creds.accountSyncCounter = 7
const start = Date.now()
const results = await Promise.allSettled([saveCreds(), close()])
const ms = Date.now() - start
results.push(...(await Promise.allSettled([store.close()])))
await pool.end()
console.log(JSON.stringify({ results: results.map(({ status }) => status), ms }))
