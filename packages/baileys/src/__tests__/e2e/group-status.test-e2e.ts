import { jest } from '@jest/globals'
import type { WAMessage } from '../../Types'
import { isGroupStatusStanza } from '../../Utils/group-status'
import { normalizeMessageContent } from '../../Utils/messages'
import { type BinaryNode, getBinaryNodeChild } from '../../WABinary'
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

/** Records every stanza the client receives, so a test can check the wire shape of a delivery */
const recordStanzas = (client: TestClient) => {
	const stanzas: BinaryNode[] = []
	const onFrame = (frame: Uint8Array | BinaryNode) => {
		if (!(frame instanceof Uint8Array)) {
			stanzas.push(frame)
		}
	}

	client.sock.ws.on('frame', onFrame)
	return {
		byId: (id: string | null | undefined) => stanzas.find(node => node.attrs.id === id),
		stop: () => client.sock.ws.off('frame', onFrame)
	}
}

describe('Group status', () => {
	let alice: TestClient
	let bob: TestClient
	let aliceStanzas: ReturnType<typeof recordStanzas>
	let bobStanzas: ReturnType<typeof recordStanzas>

	beforeAll(async () => {
		alice = await TestClient.connect()
		bob = await TestClient.connect()
		aliceStanzas = recordStanzas(alice)
		bobStanzas = recordStanzas(bob)
	})

	afterAll(async () => {
		aliceStanzas?.stop()
		bobStanzas?.stop()
		await Promise.all([alice?.cleanup(), bob?.cleanup()])
	})

	test('alice posts a group status, bob receives it as a status stanza and reacts to it', async () => {
		const groupJid = await createGroup(alice, 'Group Status', [bob])

		const text = `group status ${Date.now()}`
		const bobReceives = bob.waitForMessage(
			msg => msg.key?.remoteJid === groupJid && normalizeMessageContent(msg.message)?.extendedTextMessage?.text === text
		)
		const posted = await alice.sock.sendMessage(groupJid, { text }, { groupStatus: true })
		expect(posted?.isGroupStatus).toBe(true)

		const received = (await bobReceives) as WAMessage
		expect(received.isGroupStatus).toBe(true)
		expect(received.message?.groupStatusMessageV2?.message?.extendedTextMessage?.contextInfo?.isGroupStatus).toBe(true)

		// WA Web receives group statuses as <status from="<group>@g.us"> (WASmaxInStatusDeliverFromGroupMixin)
		const postStanza = bobStanzas.byId(posted?.key.id)
		expect(postStanza?.tag).toBe('status')
		expect(postStanza?.attrs.from).toBe(groupJid)
		expect(postStanza?.attrs.type).toBe('text')
		expect(getBinaryNodeChild(postStanza, 'meta')?.attrs.is_group_status).toBe('true')
		expect(isGroupStatusStanza(postStanza!)).toBe(true)

		const aliceSeesReaction = alice.waitForMessage(
			msg => msg.key?.remoteJid === groupJid && msg.message?.reactionMessage?.key?.id === posted?.key.id
		)
		const reacted = await bob.sock.sendMessage(
			groupJid,
			{ react: { key: received.key, text: '\u{1F49A}' } },
			{ groupStatus: true }
		)
		const reaction = (await aliceSeesReaction) as WAMessage
		expect(reaction.message?.reactionMessage?.text).toBe('\u{1F49A}')
		// a reaction is sent unwrapped, so only the stanza (<status>, <meta is_group_status>) marks it
		expect(reaction.message?.groupStatusMessageV2).toBeFalsy()
		expect(reaction.isGroupStatus).toBe(true)

		const reactionStanza = aliceStanzas.byId(reacted?.key.id)
		expect(reactionStanza?.tag).toBe('status')
		expect(reactionStanza?.attrs.from).toBe(groupJid)
		expect(reactionStanza?.attrs.type).toBe('reaction')
		expect(getBinaryNodeChild(reactionStanza, 'meta')?.attrs.is_group_status).toBe('true')
	})

	test('a regular group message keeps the message tag and its meta node', async () => {
		const groupJid = await createGroup(alice, 'Group Meta', [bob])

		const name = `poll ${Date.now()}`
		const bobReceives = bob.waitForMessage(
			msg =>
				msg.key?.remoteJid === groupJid &&
				Object.keys(normalizeMessageContent(msg.message) ?? {}).some(key => key.startsWith('pollCreationMessage'))
		)
		const sent = await alice.sock.sendMessage(groupJid, { poll: { name, values: ['yes', 'no'], selectableCount: 1 } })
		const received = (await bobReceives) as WAMessage
		expect(received.isGroupStatus).toBeFalsy()

		const stanza = bobStanzas.byId(sent?.key.id)
		expect(stanza?.tag).toBe('message')
		expect(getBinaryNodeChild(stanza, 'meta')?.attrs.polltype).toBe('creation')
		expect(isGroupStatusStanza(stanza!)).toBe(false)
	})
})
