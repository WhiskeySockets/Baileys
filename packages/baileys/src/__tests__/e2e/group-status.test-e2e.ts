import { jest } from '@jest/globals'
import type { WAMessage } from '../../Types'
import { normalizeMessageContent } from '../../Utils/messages'
import { TestClient } from './helpers/test-client'

jest.setTimeout(90_000)

const createGroup = async (creator: TestClient, subject: string, members: TestClient[]): Promise<string> => {
	const uniqueSubject = `${subject}-${Date.now()}`
	const seenByMembers = members.map(m => m.waitForEvent('groups.upsert', g => g.some(x => x.subject === uniqueSubject)))
	const { id } = await creator.sock.groupCreate(
		uniqueSubject,
		members.map(m => m.meJid)
	)
	await Promise.all(seenByMembers)
	return id
}

describe('Group status', () => {
	let alice: TestClient
	let bob: TestClient

	beforeAll(async () => {
		alice = await TestClient.connect()
		bob = await TestClient.connect()
	})

	afterAll(async () => {
		await Promise.all([alice?.cleanup(), bob?.cleanup()])
	})

	test('alice posts a group status, bob receives it flagged and reacts to it', async () => {
		const groupJid = await createGroup(alice, 'Group Status', [bob])

		const text = `group status ${Date.now()}`
		const bobReceives = bob.waitForMessage(
			msg =>
				msg.key?.remoteJid === groupJid && normalizeMessageContent(msg.message)?.extendedTextMessage?.text === text
		)
		const posted = await alice.sock.sendMessage(groupJid, { text }, { groupStatus: true })
		expect(posted?.isGroupStatus).toBe(true)

		const received = (await bobReceives) as WAMessage
		// The mock server does not forward <meta>, so the flag comes from the groupStatusMessageV2 wrapper
		expect(received.isGroupStatus).toBe(true)
		expect(received.message?.groupStatusMessageV2?.message?.extendedTextMessage?.contextInfo?.isGroupStatus).toBe(
			true
		)

		const aliceSeesReaction = alice.waitForMessage(
			msg => msg.key?.remoteJid === groupJid && msg.message?.reactionMessage?.key?.id === posted?.key.id
		)
		await bob.sock.sendMessage(groupJid, { react: { key: received.key, text: '\u{1F49A}' } }, { groupStatus: true })
		const reaction = await aliceSeesReaction
		expect(reaction.message?.reactionMessage?.text).toBe('\u{1F49A}')
	})
})
