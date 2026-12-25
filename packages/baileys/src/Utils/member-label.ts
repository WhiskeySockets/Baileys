import type { BaileysEventMap, Chat, CoreEventSink } from '../Types'
import { isJidGroup, jidNormalizedUser } from '../WABinary'
import { makeBoundedLRU } from './bounded-lru'

type LabelUpdate = BaileysEventMap['group.member-tag.update']
type Edit = { time: number }

// Keep only edit times, including clears. An offline snapshot may use the member's other address.
const memberLabelTimes = new WeakMap<CoreEventSink, ReturnType<typeof makeBoundedLRU<string, Edit>>>()

/** Remember an edit if it is current. History cannot replace a live edit in the same second. */
export const rememberMemberLabel = (ev: CoreEventSink, update: LabelUpdate, history = false) => {
	const { groupId, participant, participantAlt, labelTimestamp, messageTimestamp } = update
	const time = labelTimestamp ?? messageTimestamp
	if (!participant || (history && !time)) return false
	let times = memberLabelTimes.get(ev)
	if (!times) {
		times = makeBoundedLRU<string, Edit>(10_000)
		memberLabelTimes.set(ev, times)
	}

	const key = groupId + '/' + jidNormalizedUser(participant)
	const alt = participantAlt && groupId + '/' + jidNormalizedUser(participantAlt)
	const primary = times.get(key)
	const alternate = alt ? times.get(alt) : undefined
	const previous = Math.max(primary?.time ?? 0, alternate?.time ?? 0)
	const isStale = !!previous && (!time || time < previous || (history && time === previous))
	const latest = isStale ? previous : time
	if (latest) {
		// a stale edit can still tell that both addresses are the same member
		const edit = primary ?? alternate ?? { time: latest }
		edit.time = latest
		times.set(key, edit)
		if (alt) times.set(alt, edit)
	}

	return !isStale
}

/** Publish a live or recovered member label, including clears. */
export const publishMemberLabel = (ev: CoreEventSink, update: LabelUpdate, history = false) => {
	if (rememberMemberLabel(ev, update, history)) ev.emit('group.member-tag.update', update)
}

/** Restore labels embedded in conversation participants, without replaying messages. */
export const publishHistoryMemberLabels = (ev: CoreEventSink, chats: Chat[]) => {
	for (const chat of chats) {
		if (!chat.id || !chat.participant?.length || !isJidGroup(chat.id)) continue
		for (const { userJid, memberLabel } of chat.participant) {
			if (!userJid || !memberLabel) continue
			publishMemberLabel(
				ev,
				{
					groupId: chat.id,
					participant: userJid,
					label: memberLabel.label ?? '',
					labelTimestamp: Number(memberLabel.labelTimestamp) || undefined,
					showAdminBadge: !!memberLabel.showAdminBadge
				},
				true
			)
		}
	}
}
