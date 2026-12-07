import { jest } from '@jest/globals'
import type { WAMessage } from '../../Types'
import { TestClient } from './helpers/test-client'

jest.setTimeout(90_000)

describe('Group message history', () => {
	let alice: TestClient
	let bob: TestClient
	let charlie: TestClient

	beforeAll(async () => {
		alice = await TestClient.connect()
		bob = await TestClient.connect()
		charlie = await TestClient.connect()
	})

	afterAll(async () => {
		await Promise.all([alice?.cleanup(), bob?.cleanup(), charlie?.cleanup()])
	})

	test('alice sends recent messages to charlie after adding him, charlie imports them', async () => {
		const subject = `History Group-${Date.now()}`
		const bobSeesGroup = bob.waitForEvent('groups.upsert', g => g.some(x => x.subject === subject))
		const { id: groupJid } = await alice.sock.groupCreate(subject, [bob.meJid], {
			memberShareGroupHistoryMode: 'all_member_share'
		})
		await bobSeesGroup

		const history: WAMessage[] = []
		for (const text of [`first ${Date.now()}`, `second ${Date.now()}`]) {
			const bobReceives = bob.waitForText(text, { remoteJid: groupJid })
			history.push((await alice.sock.sendMessage(groupJid, { text }))!)
			await bobReceives
		}

		const charlieSeesGroup = charlie.waitForEvent('groups.upsert', g => g.some(x => x.id === groupJid))
		await alice.sock.groupParticipantsUpdate(groupJid, [charlie.meJid], 'add')
		await charlieSeesGroup

		const bundleArrives = charlie.waitForMessage(
			m => m.key?.remoteJid === groupJid && !!m.message?.messageHistoryBundle
		)
		const bobGetsNotice = bob.waitForMessage(m => m.key?.remoteJid === groupJid && !!m.message?.messageHistoryNotice)
		const { bundle, notice } = await alice.sock.sendGroupHistory(groupJid, [charlie.meJid], history)
		expect(notice).toBeDefined()
		await bobGetsNotice

		// charlie already has the history: alice (who sent it) and bob (who saw the notice) do not send it again
		await expect(alice.sock.sendGroupHistory(groupJid, [charlie.meJid], history)).rejects.toThrow(/already got/)
		await new Promise(resolve => setTimeout(resolve, 500))
		await expect(bob.sock.sendGroupHistory(groupJid, [charlie.meJid], history)).rejects.toThrow(/already got/)

		const received = await bundleArrives
		expect(received.key?.id).toBe(bundle.key.id)
		const imported = await charlie.sock.importGroupHistoryBundle(received as WAMessage)
		expect(imported.map(m => m.message?.extendedTextMessage?.text ?? m.message?.conversation).sort()).toEqual(
			history.map(m => m.message?.extendedTextMessage?.text ?? m.message?.conversation).sort()
		)
		for (const msg of imported) {
			expect(msg.key.remoteJid).toBe(groupJid)
			expect(msg.key.fromMe).toBe(false)
			expect(msg.groupHistoryIndividualMessageInfo?.bundleMessageKey?.id).toBe(bundle.key.id)
		}
	})
})
