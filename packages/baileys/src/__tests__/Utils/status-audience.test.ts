import { proto } from 'protococktail'
import { chatModificationToAppPatch } from '../../Utils/chat-utils'
import {
	getStatusAudienceMetadata,
	normalizeStatusAudienceSetting,
	resolveStatusAudience
} from '../../Utils/status-audience'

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

describe('resolveStatusAudience', () => {
	const { ALLOW_LIST, DENY_LIST, CONTACTS, CUSTOM_LIST, CLOSE_FRIENDS } = StatusDistributionMode
	const pn = '123@s.whatsapp.net'
	const other = '123@lid'
	const options = {
		isCurrent: true,
		contactsComplete: true,
		contacts: [pn, FRIEND, other, '123:5@lid'],
		mappings: [{ pn, lid: FRIEND }]
	}

	it('deduplicates contacts and applies exclusions across devices in both directions', () => {
		expect(resolveStatusAudience({ mode: CONTACTS }, options)).toEqual([FRIEND, other])
		for (const excluded of ['123:7@c.us', FRIEND]) {
			expect(resolveStatusAudience({ mode: DENY_LIST, userJid: [excluded] }, options)).toEqual([other])
		}
	})

	it('only narrows the account setting and never fills in an empty audience', () => {
		const setting = { mode: ALLOW_LIST, userJid: [FRIEND] }
		expect(resolveStatusAudience(setting, { ...options, recipients: [pn, other] })).toEqual([FRIEND])
		expect(resolveStatusAudience(setting, { ...options, recipients: [] })).toEqual([])
		expect(resolveStatusAudience({ mode: ALLOW_LIST, userJid: [] }, { isCurrent: true })).toEqual([])
		expect(resolveStatusAudience({ mode: DENY_LIST, userJid: [other] }, { ...options, recipients: [other] })).toEqual(
			[]
		)
	})

	it('limits a selected list to eligible contacts and rejects ambiguous lists', () => {
		const list = { ...closeFriends, userJid: [pn, '8@lid'] }
		expect(resolveStatusAudience({ mode: CUSTOM_LIST, customLists: [family, list] }, options)).toEqual([FRIEND])
		expect(resolveStatusAudience({ mode: CLOSE_FRIENDS, customLists: [list] }, options)).toEqual([FRIEND])
		expect(() =>
			resolveStatusAudience({ mode: CUSTOM_LIST, customLists: [list, { ...family, isSelected: true }] }, options)
		).toThrow()
	})

	it('refuses stale, missing, conflicting or malformed inputs before returning recipients', () => {
		for (const change of [
			{ isCurrent: false },
			{ contactsComplete: false },
			{ contacts: undefined },
			{ mappings: [] },
			{ mappings: [...options.mappings, { pn, lid: other }] },
			{ mappings: [...options.mappings, { pn: '5@s.whatsapp.net', lid: FRIEND }] }
		]) {
			expect(() => resolveStatusAudience({ mode: CONTACTS }, { ...options, ...change })).toThrow()
		}

		for (const userJid of [undefined, ['invalid'], ['4@s.whatsapp.net'], ['9@g.us'], ['1:bad@lid']]) {
			expect(() => resolveStatusAudience({ mode: DENY_LIST, userJid }, options)).toThrow()
		}

		expect(() => resolveStatusAudience({}, options)).toThrow()
	})
})
