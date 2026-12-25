import type { NewChatMessageCapInfo, NewChatQuota } from '../Types'
import { NewChatMessageCappingStatusType } from '../Types'

const toNumber = (value: string | number | null | undefined): number | undefined => {
	if (value === undefined || value === null || value === '') return undefined
	const parsed = Number(value)
	return Number.isFinite(parsed) ? parsed : undefined
}

/**
 * Tells how much of a limit for new chats is left, in the unit of the limit you pass.
 * WhatsApp sends `-1` with the status `NONE` for an account without a limit.
 *
 * @param info - what `fetchNewChatMessageCap` returned, or the `message-capping.update` event
 * @param now - the time to check the cycle against. Now by default
 * @returns the state of the limit, and what is left of it
 */
export const getNewChatQuota = (info: NewChatMessageCapInfo, now: Date = new Date()): NewChatQuota => {
	const total = toNumber(info.total_quota)
	const used = toNumber(info.used_quota)
	const isCapped = info.capping_status === NewChatMessageCappingStatusType.CAPPED
	// 0 stands for no cycle
	const cycleEnd = toNumber(info.cycle_end_timestamp) || undefined
	const cycle = cycleEnd ? { cycleEndsAt: new Date(cycleEnd * 1000) } : {}

	if (total !== undefined && total < 0) {
		// a limit that is reached but has no size contradicts itself, and other negative numbers have no meaning
		const isUnlimited = total === -1 && info.capping_status === NewChatMessageCappingStatusType.NONE
		return { state: isUnlimited ? 'unlimited' : 'unknown', ...cycle }
	}

	if (cycle.cycleEndsAt && now >= cycle.cycleEndsAt) {
		return { state: 'expired', ...cycle }
	}

	if (total === undefined || (used === undefined && !isCapped)) {
		return { state: 'unknown', ...cycle }
	}

	const counted = Math.max(used ?? total, 0)
	return {
		state: 'limited',
		total,
		used: counted,
		remaining: isCapped ? 0 : Math.max(total - counted, 0),
		...cycle
	}
}
