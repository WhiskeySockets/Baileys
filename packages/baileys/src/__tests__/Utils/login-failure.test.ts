import { jest } from '@jest/globals'
import { parseLoginFailure } from '../../Utils/login-failure'

const parse = (attrs: Record<string, string>) => parseLoginFailure({ tag: 'failure', attrs })

describe('parseLoginFailure', () => {
	it.each([
		['400', 'server-error'],
		['401', 'logged-out'],
		['402', 'temporarily-banned'],
		['403', 'locked'],
		['405', 'client-outdated'],
		['406', 'banned'],
		['409', 'bad-client'],
		['500', 'server-error'],
		['501', 'server-error'],
		['503', 'server-error'],
		['418', 'unknown']
	])('classifies reason %s as %s', (reason, kind) => {
		expect(parse({ reason, location: 'xyz' })).toEqual({ kind, reason: +reason })
	})

	it('reads when a temporary ban ends', () => {
		jest.useFakeTimers({ now: 1_700_000_000_000 })
		try {
			expect(
				parse({ reason: '402', code: '101', expire: '3600', message: 'Banned', url: 'https://example.com' })
			).toEqual({
				kind: 'temporarily-banned',
				reason: 402,
				code: '101',
				expiresAt: new Date(1_700_003_600_000),
				message: 'Banned',
				url: 'https://example.com'
			})
		} finally {
			jest.useRealTimers()
		}
	})

	it('leaves out an end it cannot read', () => {
		expect(parse({ reason: '402', expire: 'soon' })).toEqual({ kind: 'temporarily-banned', reason: 402 })
		expect(parse({ reason: '402' })).toEqual({ kind: 'temporarily-banned', reason: 402 })
	})

	it("passes on WhatsApp's notice, but not the token for an appeal", () => {
		expect(
			parse({
				reason: '403',
				logout_message_header: 'Account locked',
				logout_message_subtext: 'Open WhatsApp on your phone',
				appeal_token: 'token'
			})
		).toEqual({
			kind: 'locked',
			reason: 403,
			noticeTitle: 'Account locked',
			noticeText: 'Open WhatsApp on your phone'
		})
	})

	it('treats a missing reason like the close code does', () => {
		expect(parse({})).toEqual({ kind: 'server-error', reason: 500 })
	})
})
