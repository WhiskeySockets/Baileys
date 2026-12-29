import { describe, expect, it } from '@jest/globals'
import { spawnSync } from 'child_process'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { DisconnectReason } from '../../../Types'
import { sessionFromGo } from '../../../Utils/auth-store/records'
import { initAuthCreds } from '../../../Utils/auth-utils'
import { Curve } from '../../../Utils/crypto'
import { encodeBigEndian } from '../../../Utils/generics'
import { parseAndInjectE2ESessions, xmppPreKey, xmppSignedPreKey } from '../../../Utils/signal'
import type { BinaryNode } from '../../../WABinary'
import { DATABASES, fixtureRows } from '../../TestUtils/auth-database'
import { openInBaileys, pair } from '../../TestUtils/signal-side'

const JID = '9222:7@lid'

/** The entry of a device in the answer to a key query */
const makeUser = (): BinaryNode => {
	const creds = initAuthCreds()
	return {
		tag: 'user',
		attrs: { jid: JID },
		content: [
			{ tag: 'registration', attrs: {}, content: encodeBigEndian(creds.registrationId) },
			{ tag: 'identity', attrs: {}, content: creds.signedIdentityKey.public },
			xmppPreKey(Curve.generateKeyPair(), 1),
			xmppSignedPreKey(creds.signedPreKey)
		]
	}
}

describe.each(DATABASES)('a session in %s', (_, makeDatabase) => {
	it('that another process saves after it was read as missing is kept', async () => {
		const database = await makeDatabase()
		const me = await openInBaileys(database, 'alice')
		try {
			pair(me.creds, '444:5@s.whatsapp.net', '9444:5@lid')
			await me.saveCreds()
			const id = me.repository.jidToSignalProtocolAddress(JID)
			const record = Buffer.from(sessionFromGo(fixtureRows('whatsmeow_sessions')[0]!.session)).toString('base64')
			const script = join(dirname(fileURLToPath(import.meta.url)), '../../TestUtils/session-writer.ts')
			const loader = process.versions.bun === undefined ? ['--import', 'tsx'] : []
			const rows = () => database.query<{ session: Uint8Array }>('SELECT their_id, session FROM whatsmeow_sessions')
			let written: Awaited<ReturnType<typeof rows>> = []
			const setUp = parseAndInjectE2ESessions(
				{ tag: 'iq', attrs: {}, content: [{ tag: 'list', attrs: {}, content: [makeUser()] }] },
				me.repository,
				true,
				undefined,
				// runs after the read and before the session is made
				async () => {
					const args = [...loader, script, database.dialect, database.address, 'alice', id, record]
					const { status, stderr } = spawnSync(process.execPath, args, {
						encoding: 'utf8',
						env: { ...process.env, NODE_OPTIONS: '' }
					})
					expect([status, stderr]).toEqual([0, ''])
					written = await rows()
					expect(written).toHaveLength(1)
				}
			)
			await expect(setUp).rejects.toMatchObject({ output: { statusCode: DisconnectReason.connectionReplaced } })
			expect(await rows()).toEqual(written)
			expect(await database.query('SELECT * FROM whatsmeow_identity_keys')).toEqual([])
		} finally {
			await me.store.close()
			await database.drop()
		}
	}, 30_000)
})
