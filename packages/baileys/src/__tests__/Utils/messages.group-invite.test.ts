import { Boom } from '@hapi/boom'
import { jest } from '@jest/globals'
import { proto } from 'protococktail'
import { generateWAMessageContent } from '../../Utils/messages'

const baseInvite = {
	jid: '120363000000000000@g.us',
	inviteCode: 'INVITE123',
	inviteExpiration: 1700000000,
	subject: 'Weekend Hike',
	text: 'Join our group'
}

describe('generateWAMessageContent groupInvite', () => {
	it('sends the invite without a thumbnail when getProfilePicUrl rejects (e.g. 404 item-not-found)', async () => {
		const warn = jest.fn()
		const content = await generateWAMessageContent({ groupInvite: baseInvite }, {
			getProfilePicUrl: async () => {
				throw new Boom('item-not-found', { statusCode: 404 })
			},
			logger: { warn } as never
		} as never)

		expect(content.groupInviteMessage).toMatchObject({
			groupJid: baseInvite.jid,
			inviteCode: baseInvite.inviteCode,
			inviteExpiration: baseInvite.inviteExpiration,
			groupName: baseInvite.subject,
			caption: baseInvite.text
		})
		expect(content.groupInviteMessage?.jpegThumbnail).toBeFalsy()
		expect(warn).toHaveBeenCalledTimes(1)
	})

	it('uses a caller-supplied jpegThumbnail and groupType without fetching the profile picture', async () => {
		const getProfilePicUrl = jest.fn<() => Promise<string | undefined>>()
		const thumb = Buffer.from([0xff, 0xd8, 0xff, 0xd9])
		const content = await generateWAMessageContent(
			{
				groupInvite: {
					...baseInvite,
					jpegThumbnail: thumb,
					groupType: proto.Message.GroupInviteMessage.GroupType.PARENT
				}
			},
			{ getProfilePicUrl } as never
		)

		expect(getProfilePicUrl).not.toHaveBeenCalled()
		expect(Buffer.from(content.groupInviteMessage!.jpegThumbnail!)).toEqual(thumb)
		expect(content.groupInviteMessage?.groupType).toBe(proto.Message.GroupInviteMessage.GroupType.PARENT)
	})

	it('accepts a base64 jpegThumbnail string', async () => {
		const thumb = Buffer.from([0xff, 0xd8, 0xff, 0xd9])
		const content = await generateWAMessageContent(
			{
				groupInvite: {
					...baseInvite,
					jpegThumbnail: thumb.toString('base64')
				}
			},
			{} as never
		)

		expect(Buffer.from(content.groupInviteMessage!.jpegThumbnail!)).toEqual(thumb)
	})
})
