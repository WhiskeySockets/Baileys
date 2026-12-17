import { isUsernameKey, normalizeUsername, validateUsername } from '../../Utils/username'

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
