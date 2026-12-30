import { describe, expect, it } from '@jest/globals'
import { extractUrlFromText } from '../../Utils/messages'

describe('extractUrlFromText', () => {
	it('returns the first https link', () => {
		expect(extractUrlFromText('see https://example.com/a')).toBe('https://example.com/a')
	})

	it('returns an http link', () => {
		expect(extractUrlFromText('see http://example.com/a')).toBe('http://example.com/a')
	})

	it('matches the scheme case-insensitively and keeps the original text', () => {
		expect(extractUrlFromText('see HTTPS://Example.com/a')).toBe('HTTPS://Example.com/a')
		expect(extractUrlFromText('see HTTP://example.com')).toBe('HTTP://example.com')
	})

	it('still skips a link that carries credentials', () => {
		expect(extractUrlFromText('see https://user:pass@example.com/a')).toBeUndefined()
		expect(extractUrlFromText('see http://user:pass@example.com/a')).toBeUndefined()
	})
})
