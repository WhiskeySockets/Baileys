import { afterEach, beforeEach, describe, expect, it } from '@jest/globals'
import type { AuthStore } from '../../../Utils/open-auth-store'
import { ALL_DATABASES, type TestDatabase } from '../../TestUtils/auth-database'
import { pair } from '../../TestUtils/signal-side'

const JID_A = '111:5@s.whatsapp.net'
const LID_A = '9111:5@lid'

describe.each(ALL_DATABASES)('whatsmeow_lid_map lookups in %s', (_, makeDatabase) => {
	let db: TestDatabase
	let store: AuthStore

	beforeEach(async () => {
		db = await makeDatabase()
		store = await db.openStore()
	})

	afterEach(async () => {
		await store?.close()
		await db?.drop()
	})

	it('uses one single-branch query for one-direction lookups, one compound query for mixed, and zero for empty', async () => {
		const statements: string[] = []
		let recording = false
		const hooked = await db.openWithHook((sql, when) => {
			if (recording && when === 'before') statements.push(sql)
		})
		try {
			const acc = await hooked.account('lid-lookup')
			pair(acc.state.creds, JID_A, LID_A)
			await acc.saveCreds()
			await acc.state.keys.set({
				'lid-mapping': {
					'15550001111': '90000001111',
					'90000001111_reverse': '15550001111',
					'15550002222': '90000002222',
					'90000002222_reverse': '15550002222'
				}
			})

			// Empty list: 0 queries
			statements.length = 0
			recording = true
			expect(await acc.state.keys.get('lid-mapping', [])).toEqual({})
			recording = false
			expect(statements).toHaveLength(0)

			// PN-only: 1 statement, no OR branch
			statements.length = 0
			recording = true
			expect(await acc.state.keys.get('lid-mapping', ['15550001111'])).toEqual({
				'15550001111': '90000001111'
			})
			recording = false
			expect(statements).toHaveLength(1)
			expect(statements[0]).toContain('whatsmeow_lid_map')
			expect(statements[0]).not.toContain(' OR ')

			// LID-only: 1 statement, no OR branch
			statements.length = 0
			recording = true
			expect(await acc.state.keys.get('lid-mapping', ['90000002222_reverse'])).toEqual({
				'90000002222_reverse': '15550002222'
			})
			recording = false
			expect(statements).toHaveLength(1)
			expect(statements[0]).toContain('whatsmeow_lid_map')
			expect(statements[0]).not.toContain(' OR ')

			// Mixed PN + LID: 1 compound statement, returning only requested keys
			statements.length = 0
			recording = true
			expect(await acc.state.keys.get('lid-mapping', ['15550001111', '90000002222_reverse'])).toEqual({
				'15550001111': '90000001111',
				'90000002222_reverse': '15550002222'
			})
			recording = false
			expect(statements).toHaveLength(1)
			expect(statements[0]).toContain('whatsmeow_lid_map')
			expect(statements[0]).toContain(' UNION ALL ')
			expect(await acc.state.keys.get('lid-mapping', ['15550001111', '90000001111_reverse'])).toEqual({
				'15550001111': '90000001111',
				'90000001111_reverse': '15550001111'
			})

			await acc.close()
		} finally {
			await hooked.close()
		}
	})
})
