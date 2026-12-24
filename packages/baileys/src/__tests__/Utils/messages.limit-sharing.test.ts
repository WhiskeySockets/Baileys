import { proto } from 'protococktail'
import { isGroupStatusAddon } from '../../Utils/group-status'
import { generateWAMessageContent, generateWAMessageFromContent, normalizeMessageContent } from '../../Utils/messages'

describe('limitSharing message generation', () => {
	it.each([true, false])(
		'wraps LIMIT_SHARING protocolMessage inside limitSharingMessage (enabled=%s)',
		async enabled => {
			const content = await generateWAMessageContent({ limitSharing: enabled }, {} as never)

			expect(content.protocolMessage).toBeFalsy()
			const protocol = content.limitSharingMessage?.message?.protocolMessage
			expect(protocol).toMatchObject({
				type: proto.Message.ProtocolMessage.Type.LIMIT_SHARING,
				limitSharing: {
					sharingLimited: enabled,
					trigger: proto.LimitSharing.TriggerType.CHAT_SETTING,
					initiatedByMe: true
				}
			})
			expect(Number(protocol?.limitSharing?.limitSharingSettingTimestamp)).toBeGreaterThan(0)
			expect(normalizeMessageContent(content)?.protocolMessage?.type).toBe(
				proto.Message.ProtocolMessage.Type.LIMIT_SHARING
			)
		}
	)

	it('does not attach ephemeralExpiration to limitSharingMessage', async () => {
		const content = await generateWAMessageContent({ limitSharing: true }, {} as never)
		const full = generateWAMessageFromContent('100000000002@s.whatsapp.net', content, {
			userJid: '100000000001@s.whatsapp.net',
			ephemeralExpiration: 86400
		})

		expect(full.message?.limitSharingMessage?.message?.protocolMessage?.type).toBe(
			proto.Message.ProtocolMessage.Type.LIMIT_SHARING
		)
		expect(JSON.stringify(full.message)).not.toContain('expiration')
	})

	it('is not sent as a group status post', async () => {
		const content = await generateWAMessageContent({ limitSharing: true }, {} as never)
		expect(isGroupStatusAddon(content)).toBe(true)
	})
})
