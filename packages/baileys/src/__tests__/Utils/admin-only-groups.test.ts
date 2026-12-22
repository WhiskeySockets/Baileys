import { jest } from '@jest/globals'
import P from 'pino'
import { proto } from 'protococktail'
import type { GroupMetadata, GroupParticipant, WAMessage } from '../../Types'
import { makeNonAdminMessageCheck } from '../../Utils/admin-only-groups'

const GROUP = '120363000000000001@g.us'
const ADMIN_LID = '200000000000001@lid'
const ADMIN_PN = '15550000001@s.whatsapp.net'
const MEMBER_LID = '200000000000002@lid'
const MEMBER_PN = '15550000002@s.whatsapp.net'

const ADMIN: GroupParticipant = { id: ADMIN_LID, phoneNumber: ADMIN_PN, admin: 'admin' }
const MEMBER: GroupParticipant = { id: MEMBER_LID, phoneNumber: MEMBER_PN, admin: null }

const group = (extra: Partial<GroupMetadata> = {}): GroupMetadata => ({
	id: GROUP,
	owner: undefined,
	subject: 'Announcements',
	announce: true,
	participants: [ADMIN, MEMBER],
	...extra
})

const message = (
	key: Partial<WAMessage['key']> = {},
	content: proto.IMessage | undefined = { conversation: 'hi' }
): WAMessage => ({
	key: { remoteJid: GROUP, fromMe: false, id: 'A1', participant: MEMBER_LID, ...key },
	message: content
})

const setup = (metadata: GroupMetadata | undefined, enabled = true) => {
	const cachedGroupMetadata = jest.fn(async () => metadata)
	const lidMapping = {
		getLIDForPN: jest.fn<(pn: string) => Promise<string | null>>().mockResolvedValue(null),
		getPNForLID: jest.fn<(lid: string) => Promise<string | null>>().mockResolvedValue(null)
	}
	const check = makeNonAdminMessageCheck(
		{ dropNonAdminMessages: enabled, cachedGroupMetadata },
		lidMapping,
		P({ level: 'silent' })
	)
	return { check, cachedGroupMetadata, lidMapping }
}

describe('dropNonAdminMessages', () => {
	it('does not read the cache when the option is off', async () => {
		const { check, cachedGroupMetadata } = setup(group(), false)
		expect(await check(message())).toBe(false)
		expect(cachedGroupMetadata).not.toHaveBeenCalled()
	})

	it.each([
		['a member', message()],
		['a member addressed by phone number', message({ participant: MEMBER_PN })],
		['a sender missing from the list', message({ participant: '200000000000009@lid' })],
		['a disappearing message', message({}, { ephemeralMessage: { message: { conversation: 'hi' } } })]
	])('blocks %s', async (_, msg) => {
		expect(await setup(group()).check(msg)).toBe(true)
	})

	it.each([
		['an admin', message({ participant: ADMIN_LID })],
		['an admin device', message({ participant: '200000000000001:7@lid' })],
		['an admin addressed by phone number', message({ participant: ADMIN_PN })],
		['our own message', message({ fromMe: true })],
		['a direct message', message({ remoteJid: MEMBER_PN, participant: undefined })]
	])('keeps %s', async (_, msg) => {
		expect(await setup(group()).check(msg)).toBe(false)
	})

	it.each([
		['the group is not cached', undefined],
		['everyone can send', group({ announce: false })],
		['the cached list has no admins', group({ participants: [MEMBER] })]
	])('keeps the message when %s', async (_, metadata) => {
		expect(await setup(metadata).check(message())).toBe(false)
	})

	it('keeps the message when the cache throws', async () => {
		const { check, cachedGroupMetadata } = setup(group())
		cachedGroupMetadata.mockRejectedValue(new Error('cache down'))
		expect(await check(message())).toBe(false)
	})

	it.each<[string, proto.IMessage]>([
		['reactions', { reactionMessage: { text: '👍' } }],
		['poll votes', { pollUpdateMessage: {} }],
		['event responses', { encEventResponseMessage: {} }],
		['deletions', { protocolMessage: { type: proto.Message.ProtocolMessage.Type.REVOKE } }],
		[
			'cancelled scheduled messages',
			{ protocolMessage: { type: proto.Message.ProtocolMessage.Type.MESSAGE_UNSCHEDULE } }
		],
		['member tag changes', { protocolMessage: { type: proto.Message.ProtocolMessage.Type.GROUP_MEMBER_LABEL_CHANGE } }],
		['disappearing reactions', { ephemeralMessage: { message: { reactionMessage: { text: '👍' } } } }],
		[
			'deletions in any wrapper Baileys opens',
			{
				documentWithCaptionMessage: {
					message: { protocolMessage: { type: proto.Message.ProtocolMessage.Type.REVOKE } }
				}
			}
		],
		['sender keys', { senderKeyDistributionMessage: {}, messageContextInfo: {} }]
	])('keeps %s from members', async (_, content) => {
		expect(await setup(group()).check(message({}, content))).toBe(false)
	})

	it.each<[string, proto.IMessage]>([
		['an edit', { protocolMessage: { type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT } }],
		[
			'a wrapped disappearing messages setting',
			{
				documentWithCaptionMessage: {
					message: {
						protocolMessage: {
							type: proto.Message.ProtocolMessage.Type.EPHEMERAL_SETTING,
							ephemeralExpiration: 86_400
						}
					}
				}
			}
		],
		[
			'text sent inside a deletion',
			{
				protocolMessage: {
					type: proto.Message.ProtocolMessage.Type.REVOKE,
					editedMessage: { conversation: 'hi' }
				}
			}
		],
		['text sent along with a reaction', { reactionMessage: { text: '👍' }, conversation: 'hi' }],
		[
			'text sent next to a wrapped reaction',
			{ conversation: 'hi', ephemeralMessage: { message: { reactionMessage: { text: '👍' } } } }
		],
		['text in a wrapped caption', { documentWithCaptionMessage: { message: { conversation: 'hi' } } }],
		['text in a field that is not named a message', { eventCoverImage: { message: { conversation: 'hi' } } }],
		['a comment outside a community announcement group', { encCommentMessage: {} }]
	])('blocks %s from members', async (_, content) => {
		expect(await setup(group()).check(message({}, content))).toBe(true)
	})

	it('blocks content wrapped more often than Baileys opens', async () => {
		const wrap = (times: number) => {
			let content: proto.IMessage = { reactionMessage: { text: '👍' } }
			for (let i = 0; i < times; i++) {
				content = { ephemeralMessage: { message: content } }
			}

			return content
		}

		const { check } = setup(group())
		expect(await check(message({}, wrap(5)))).toBe(false)
		expect(await check(message({}, wrap(6)))).toBe(true)
		expect(await check(message({}, wrap(20_000)))).toBe(true)
	})

	it('keeps comments in community announcement groups', async () => {
		const { check } = setup(group({ isCommunityAnnounce: true }))
		expect(await check(message({}, { encCommentMessage: {} }))).toBe(false)
	})

	describe('when the list only has phone numbers', () => {
		const metadata = group({ participants: [{ id: ADMIN_PN, admin: 'superadmin' }, { id: MEMBER_PN }] })

		it('matches a LID sender through participantAlt', async () => {
			const { check, lidMapping } = setup(metadata)
			expect(await check(message({ participant: ADMIN_LID, participantAlt: ADMIN_PN }))).toBe(false)
			expect(await check(message({ participantAlt: MEMBER_PN }))).toBe(true)
			expect(lidMapping.getPNForLID).not.toHaveBeenCalled()
		})

		it('matches a LID sender through the stored mapping', async () => {
			const { check, lidMapping } = setup(metadata)
			lidMapping.getPNForLID.mockImplementation(async lid => (lid === ADMIN_LID ? ADMIN_PN : MEMBER_PN))
			expect(await check(message({ participant: ADMIN_LID }))).toBe(false)
			expect(await check(message())).toBe(true)
		})

		it('keeps the message when the phone number is unknown', async () => {
			expect(await setup(metadata).check(message())).toBe(false)
		})
	})
})
