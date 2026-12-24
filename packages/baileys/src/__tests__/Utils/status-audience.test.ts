import { proto } from 'protococktail'
import { chatModificationToAppPatch } from '../../Utils/chat-utils'
import { getStatusAudienceMetadata, normalizeStatusAudienceSetting } from '../../Utils/status-audience'

const { StatusDistributionMode } = proto.SyncActionValue.StatusPrivacyAction
const FRIEND = '200000000002@lid'

const closeFriends = {
	listId: 'close_friends',
	name: 'Close friends',
	emoji: '⭐',
	isSelected: true,
	userJid: [FRIEND]
}
const family = { listId: 'list-2', name: 'Family', emoji: '🏠', isSelected: false, userJid: [] }

describe('getStatusAudienceMetadata', () => {
	it('uses the custom list type and leaves out empty fields', () => {
		const audienceType = proto.ContextInfo.StatusAudienceMetadata.AudienceType.CUSTOM_LIST
		expect(getStatusAudienceMetadata(family)).toEqual({ audienceType, listName: 'Family', listEmoji: '🏠' })
		expect(getStatusAudienceMetadata({ name: '', emoji: null })).toEqual({ audienceType })
	})
})

describe('statusAudience app state patch', () => {
	it('writes the setting WhatsApp Web writes', () => {
		const patch = chatModificationToAppPatch(
			{ statusAudience: { mode: StatusDistributionMode.CUSTOM_LIST, customLists: [closeFriends, family] } },
			''
		)
		expect(patch).toMatchObject({
			index: ['status_privacy'],
			type: 'regular_high',
			apiVersion: 7,
			operation: proto.SyncdMutation.SyncdOperation.SET
		})
		expect(patch.syncAction.statusPrivacy).toMatchObject({
			mode: StatusDistributionMode.CUSTOM_LIST,
			customLists: [closeFriends, family]
		})
	})

	it('keeps every field of a setting that was stored as JSON', () => {
		const received = proto.SyncActionValue.StatusPrivacyAction.fromObject({
			mode: StatusDistributionMode.CUSTOM_LIST,
			userJid: [FRIEND],
			shareToFb: true,
			shareToIg: false,
			customLists: [closeFriends, family],
			modes: [StatusDistributionMode.CONTACTS]
		})
		const restored = normalizeStatusAudienceSetting(JSON.parse(JSON.stringify(received)))
		expect(JSON.stringify(restored)).toBe(JSON.stringify(received))
	})

	it('cleans the JIDs without changing the setting passed in', () => {
		const setting = {
			mode: StatusDistributionMode.CUSTOM_LIST,
			customLists: [{ ...closeFriends, userJid: ['200000000002:3@lid', FRIEND] }]
		}
		expect(normalizeStatusAudienceSetting(setting).customLists![0]!.userJid).toEqual([FRIEND])
		expect(setting.customLists[0]!.userJid).toHaveLength(2)
	})

	it.each([
		['no mode', { customLists: [closeFriends] }, 'valid mode'],
		['an unknown mode', { mode: 99 as never }, 'valid mode'],
		['a list without listId', { mode: StatusDistributionMode.CONTACTS, customLists: [{ name: 'x' }] }, 'listId'],
		['no selected list', { mode: StatusDistributionMode.CUSTOM_LIST, customLists: [family] }, 'isSelected']
	])('refuses %s', (_, setting, message) => {
		expect(() => normalizeStatusAudienceSetting(setting)).toThrow(message)
	})
})
