import {
	type NewChatMessageCapInfo,
	NewChatMessageCappingMVStatusType,
	NewChatMessageCappingOTEStatusType,
	NewChatMessageCappingStatusType
} from '../../Types'
import { getNewChatQuota } from '../../Utils/new-chat-quota'

const now = new Date(1_700_000_000_000)
const cycleEnd = 1_700_086_400

const limited = (overrides: NewChatMessageCapInfo = {}): NewChatMessageCapInfo => ({
	total_quota: 100,
	used_quota: 30,
	cycle_start_timestamp: '1699900000',
	cycle_end_timestamp: String(cycleEnd),
	server_sent_timestamp: '1700000000',
	ote_status: NewChatMessageCappingOTEStatusType.ELIGIBLE,
	mv_status: NewChatMessageCappingMVStatusType.NOT_ACTIVE,
	capping_status: NewChatMessageCappingStatusType.NONE,
	...overrides
})

describe('getNewChatQuota', () => {
	it('tells how much is left', () => {
		expect(getNewChatQuota(limited(), now)).toEqual({
			state: 'limited',
			total: 100,
			used: 30,
			remaining: 70,
			cycleEndsAt: new Date(cycleEnd * 1000)
		})
	})

	it('reads a limit that has more fields', () => {
		const info = { ...limited(), subscription_status: { status: 'ACTIVE' } }
		expect(getNewChatQuota(info, now)).toMatchObject({ state: 'limited', remaining: 70 })
	})

	it('reads -1 with NONE as no limit', () => {
		const info = limited({ total_quota: -1, used_quota: -1, cycle_end_timestamp: '0' })
		expect(getNewChatQuota(info, now)).toEqual({ state: 'unlimited' })
	})

	it('does not read -1 as no limit when WhatsApp says the limit is reached', () => {
		const info = limited({ total_quota: -1, capping_status: NewChatMessageCappingStatusType.CAPPED })
		expect(getNewChatQuota(info, now).state).toBe('unknown')
	})

	it.each([
		['the total is 0', limited({ total_quota: 0, used_quota: 0 })],
		['more is used than allowed', limited({ total_quota: 10, used_quota: 12 })],
		['WhatsApp says the limit is reached', limited({ capping_status: NewChatMessageCappingStatusType.CAPPED })]
	])('leaves nothing when %s', (_, info) => {
		expect(getNewChatQuota(info, now)).toMatchObject({ state: 'limited', remaining: 0 })
	})

	it('does not use the numbers of a cycle that is over', () => {
		const info = limited({ cycle_end_timestamp: '1699999999' })
		expect(getNewChatQuota(info, now)).toEqual({ state: 'expired', cycleEndsAt: new Date(1_699_999_999_000) })
	})

	it('ends a cycle at its last moment', () => {
		const at = (ms: number) => getNewChatQuota(limited(), new Date(cycleEnd * 1000 + ms)).state
		expect([at(-1), at(0)]).toEqual(['limited', 'expired'])
	})

	it('only reads -1 as no limit, not other negative numbers', () => {
		expect(getNewChatQuota(limited({ total_quota: -2 }), now).state).toBe('unknown')
	})

	it.each([
		{},
		limited({ used_quota: undefined }),
		limited({ total_quota: undefined }),
		limited({ total_quota: -1, capping_status: undefined })
	])('does not guess when numbers are missing', info => {
		expect(getNewChatQuota(info, now).state).toBe('unknown')
	})
})
