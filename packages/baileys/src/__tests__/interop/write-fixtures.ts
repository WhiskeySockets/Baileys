/**
 * Writes `fixtures/whatsmeow-account.json`: an account that whatsmeow used, as it is in the database, and messages for
 * it. The unit tests open it without Go. Run it with `npx tsx src/__tests__/interop/write-fixtures.ts`. All keys are
 * made here and belong to no account.
 */
import { randomBytes } from 'crypto'
import { writeFileSync } from 'fs'
import { DATABASES } from '../TestUtils/whatsmeow-database'
import { cleanUp, pairInWhatsmeow, startWhatsmeow, whatsmeowSide } from './helpers'

const [ALICE, ALICE_LID] = ['111:5@s.whatsapp.net', '9111:5@lid']
const [BOB, BOB_LID] = ['222:7@s.whatsapp.net', '9222:7@lid']
const [CAROL, CAROL_LID] = ['333:2@s.whatsapp.net', '9333:2@lid']
const GROUP = '120363000000000001@g.us'

const TABLES = [
	'device',
	'identity_keys',
	'pre_keys',
	'sessions',
	'sender_keys',
	'app_state_sync_keys',
	'app_state_version',
	'app_state_mutation_macs',
	'message_secrets',
	'privacy_tokens',
	'lid_map'
]

const [, makeDatabase] = DATABASES[0]!
const database = await makeDatabase()
const others = await makeDatabase()
const whatsmeow = startWhatsmeow()
const { call } = whatsmeow
const theirs = startWhatsmeow()
try {
	await call('open', database.go)
	await theirs.call('open', others.go)
	await pairInWhatsmeow(whatsmeow, ALICE, ALICE_LID)
	await pairInWhatsmeow(theirs, BOB, BOB_LID)
	await pairInWhatsmeow(theirs, CAROL, CAROL_LID)
	for (const side of [whatsmeow, theirs]) {
		await side.call('put-lid', { lid: '9111@lid', pn: '111@s.whatsapp.net' })
		await side.call('put-lid', { lid: '9222@lid', pn: '222@s.whatsapp.net' })
	}

	const alice = whatsmeowSide(whatsmeow, ALICE)
	const bob = whatsmeowSide(theirs, BOB)
	const carol = whatsmeowSide(theirs, CAROL)

	// Bob: an old session with a message that is still on its way, and a newer one that skipped one
	await bob.decrypt(ALICE_LID, await alice.encrypt(BOB_LID, 'one', await bob.bundle()))
	await alice.decrypt(BOB_LID, await bob.encrypt(ALICE_LID, 'two'))
	const archived = await bob.encrypt(ALICE_LID, 'on the archived session')
	await bob.decrypt(ALICE_LID, await alice.encrypt(BOB_LID, 'three', await bob.bundle()))
	const skipped = await bob.encrypt(ALICE_LID, 'skipped')
	await alice.decrypt(BOB_LID, await bob.encrypt(ALICE_LID, 'four'))
	const next = await bob.encrypt(ALICE_LID, 'next')

	// Carol, whose LID is not known: a session that she hasn't answered yet, so it still sends its handshake
	await alice.encrypt(CAROL, 'unanswered', await carol.bundle())

	const group = [await bob.encryptGroup(GROUP, 'group one'), await bob.encryptGroup(GROUP, 'group two')]
	const nextInGroup = await bob.encryptGroup(GROUP, 'group next')
	await alice.decryptGroup(GROUP, BOB_LID, { distribution: group[0]!.distribution, data: group[1]!.data })
	const fromCarol = await carol.encryptGroup(GROUP, 'group Carol')
	await alice.decryptGroup(GROUP, CAROL, { distribution: fromCarol.distribution })
	await alice.encryptGroup(GROUP, 'our own key')

	const encode = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')
	const syncKey = { device: ALICE, data: 'AAAAAAAB', extra: encode(randomBytes(32)), number: 1_700_000_000 }
	await call('put-sync-key', syncKey)
	for (const uploaded of [true, false]) {
		const { name, data } = await call('encode-patch', { device: ALICE, to: '222@s.whatsapp.net', uploaded })
		await call('apply-patches', { device: ALICE, name, patches: [data] })
	}

	await call('put-secret', { device: ALICE, chat: GROUP, to: BOB_LID, message: 'M1', data: encode(randomBytes(32)) })
	await call('put-token', { device: ALICE, to: BOB, data: encode(randomBytes(16)), number: 1_700_000_000 })
	await call('prekeys', { device: ALICE, count: 3 })
	await call('close')

	const rows: Record<string, unknown[]> = {}
	for (const table of TABLES) {
		rows[`whatsmeow_${table}`] = (await database.query(`SELECT * FROM whatsmeow_${table}`)).map(row =>
			Object.fromEntries(
				Object.entries(row).map(([name, value]) => [
					name,
					value instanceof Uint8Array ? { base64: encode(value) } : value
				])
			)
		)
	}

	const messages = {
		archived,
		skipped,
		next,
		groupSkipped: group[0]!.data,
		groupNext: nextInGroup.data,
		groupCarol: fromCarol.data
	}
	const file = new URL('../fixtures/whatsmeow-account.json', import.meta.url)
	writeFileSync(file, `${JSON.stringify({ rows, messages }, null, '\t')}\n`)
} finally {
	await database.drop()
	await others.drop()
	cleanUp()
}
