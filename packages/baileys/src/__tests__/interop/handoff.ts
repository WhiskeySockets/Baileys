/** Leave whatsmeow only what was committed by the time the last operation returned. */
import { writeSync } from 'fs'
import { Pool } from 'pg'
import { openPostgresAuthStore, openSqliteAuthStore } from '../../Utils/open-auth-store'
import { silent } from '../TestUtils/auth-database'
import { baileysSide, type Message } from '../TestUtils/signal-side'

export type Handoff =
	| { pn: string; lid: string }
	| { contact: string; group: string; direct: Message; groupData: string }

const [, , dialect, address, id, input] = process.argv as [string, string, string, string, string, string]
const request: Handoff = JSON.parse(input)
const store = await (dialect === 'postgres'
	? openPostgresAuthStore({ pool: new Pool({ connectionString: address }), logger: silent })
	: openSqliteAuthStore({ dbPath: address, logger: silent }))
const { state } = await store.account(id)
const side = baileysSide(
	state.creds,
	state.keys.claim!(() => {})
)

if ('pn' in request) {
	await side.repository.lidMapping.storeLIDPNMappings([request], { emit: false })
} else {
	const { contact, group, direct, groupData } = request
	const text = await side.decrypt(contact, direct)
	const groupText = await side.decryptGroup(group, contact, { data: groupData })
	const reply = {
		direct: await side.encrypt(contact, text),
		group: await side.encryptGroup(group, groupText)
	}
	writeSync(1, JSON.stringify(reply) + '\n')
}

process.kill(process.pid, 'SIGKILL')
