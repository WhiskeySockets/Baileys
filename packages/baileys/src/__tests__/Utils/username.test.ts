import type { GroupMetadata } from '../../Types'
import {
	getGroupMetadataUsernames,
	getMessageKeyUsernames,
	isUsernameKey,
	normalizeUsername,
	validateUsername
} from '../../Utils/username'

describe('validateUsername', () => {
	it('accepts letters, digits, underscores and inner periods', () => {
		expect(validateUsername('john.doe_99')).toBeUndefined()
		expect(validateUsername('abc')).toBeUndefined()
		expect(validateUsername('a'.repeat(35))).toBeUndefined()
	})

	it('reports the first rule a username breaks, in WA Web order', () => {
		expect(validateUsername('john-doe')).toBe('INVALID_CHARACTER')
		expect(validateUsername('ab')).toBe('INVALID_LENGTH')
		expect(validateUsername('a'.repeat(36))).toBe('INVALID_LENGTH')
		expect(validateUsername('')).toBe('INVALID_LENGTH')
		expect(validateUsername('12345')).toBe('INVALID_NO_LETTERS')
		expect(validateUsername('.john')).toBe('INVALID_PERIODS')
		expect(validateUsername('john.')).toBe('INVALID_PERIODS')
		expect(validateUsername('jo..hn')).toBe('INVALID_PERIODS')
		expect(validateUsername('WWW.john')).toBe('INVALID_WWW_PREFIX')
		expect(validateUsername('john.COM')).toBe('INVALID_DOMAIN_SUFFIX')
		expect(validateUsername('my_WhatsApp')).toBe('INVALID_WORD')
		// a character error wins over the length check
		expect(validateUsername('a-')).toBe('INVALID_CHARACTER')
	})
})

describe('isUsernameKey', () => {
	it('accepts 4 digits or 6 uppercase letters and digits', () => {
		expect(isUsernameKey('1234')).toBe(true)
		expect(isUsernameKey('AB12CD')).toBe(true)
		expect(isUsernameKey('123')).toBe(false)
		expect(isUsernameKey('12345')).toBe(false)
		expect(isUsernameKey('ab12cd')).toBe(false)
		expect(isUsernameKey('abcd')).toBe(false)
	})
})

describe('normalizeUsername', () => {
	it('strips a leading @ only', () => {
		expect(normalizeUsername('@john')).toBe('john')
		expect(normalizeUsername('john')).toBe('john')
	})
})

describe('getMessageKeyUsernames', () => {
	it('keys a 1:1 username by the LID when the chat is addressed by phone number', () => {
		expect(
			getMessageKeyUsernames({
				remoteJid: '15550000002@s.whatsapp.net',
				remoteJidAlt: '200000000000001@lid',
				remoteJidUsername: 'john'
			})
		).toEqual([
			{ id: '200000000000001@lid', username: 'john' },
			{ id: undefined, username: undefined }
		])
	})

	it('keys a group participant username by the participant LID', () => {
		expect(
			getMessageKeyUsernames({
				remoteJid: '120363000000000001@g.us',
				participant: '15550000002@s.whatsapp.net',
				participantAlt: '200000000000001@lid',
				participantUsername: 'john'
			})[1]
		).toEqual({ id: '200000000000001@lid', username: 'john' })
	})

	it('keeps a hosted LID as it is', () => {
		expect(getMessageKeyUsernames({ remoteJid: '200000000000001@hosted.lid', remoteJidUsername: 'shop' })[0]).toEqual({
			id: '200000000000001@hosted.lid',
			username: 'shop'
		})
	})
})

describe('getGroupMetadataUsernames', () => {
	it('lists the creator, subject owner, description owner and participants', () => {
		const metadata = {
			id: '120363000000000001@g.us',
			subject: 'group',
			owner: '1@lid',
			ownerUsername: 'creator',
			subjectOwner: '2@lid',
			subjectOwnerUsername: 'subject',
			descOwner: '3@lid',
			descOwnerUsername: 'desc',
			participants: [{ id: '4@lid', username: 'member', admin: null }]
		} as GroupMetadata

		expect(getGroupMetadataUsernames(metadata)).toEqual([
			{ id: '1@lid', username: 'creator' },
			{ id: '2@lid', username: 'subject' },
			{ id: '3@lid', username: 'desc' },
			{ id: '4@lid', username: 'member' }
		])
	})

	it('keys a participant by its LID when the metadata has one', () => {
		const metadata = {
			id: '120363000000000001@g.us',
			subject: 'group',
			participants: [{ id: '5@s.whatsapp.net', lid: '5@lid', username: 'member', admin: null }]
		} as GroupMetadata

		expect(getGroupMetadataUsernames(metadata)).toContainEqual({ id: '5@lid', username: 'member' })
	})
})
