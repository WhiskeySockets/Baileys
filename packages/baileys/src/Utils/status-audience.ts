import { Boom } from '@hapi/boom'
import { proto } from 'protococktail'
import type { StatusAudience } from '../Types'
import { jidNormalizedUser } from '../WABinary'

const { AudienceType } = proto.ContextInfo.StatusAudienceMetadata
const { StatusDistributionMode } = proto.SyncActionValue.StatusPrivacyAction

/**
 * Builds the mark that shows viewers which list a status was shared with. `sendMessage()` does this for you when
 * you set `statusAudience`.
 *
 * @param audience - the list's name and emoji
 * @returns the value for `contextInfo.statusAudienceMetadata`
 */
export const getStatusAudienceMetadata = ({
	name,
	emoji
}: StatusAudience): proto.ContextInfo.IStatusAudienceMetadata => ({
	// WAWebStatusCustomListUtils.toStatusAudienceMetadata: also for the close friends list
	audienceType: AudienceType.CUSTOM_LIST,
	listName: name || undefined,
	listEmoji: emoji || undefined
})

/**
 * Checks a status audience setting before it is saved, and removes device numbers and duplicates from its JIDs.
 * `updateStatusAudience()` does this for you.
 *
 * @param setting - the setting, which can come from stored JSON
 * @returns a clean copy
 * @throws `Boom` 400 if `mode` is missing or unknown, a list has no `listId`, or no list is selected for a list mode
 */
export const normalizeStatusAudienceSetting = (
	setting: proto.SyncActionValue.IStatusPrivacyAction
): proto.SyncActionValue.IStatusPrivacyAction => {
	const cleanJids = (jids: string[] | null | undefined) => [
		...new Set((jids ?? []).map(jid => jidNormalizedUser(jid)).filter(Boolean))
	]
	const action = proto.SyncActionValue.StatusPrivacyAction.fromObject({ ...setting })
	const { mode } = action
	if (typeof mode !== 'number' || !(mode in StatusDistributionMode)) {
		throw new Boom('A status audience needs a valid mode', { statusCode: 400 })
	}

	if (action.customLists.some(list => !list.listId)) {
		throw new Boom('Every custom list needs a listId', { statusCode: 400 })
	}

	const usesList = mode === StatusDistributionMode.CUSTOM_LIST || mode === StatusDistributionMode.CLOSE_FRIENDS
	if (usesList && !action.customLists.some(list => list.isSelected)) {
		throw new Boom('Select a custom list with isSelected to use this mode', { statusCode: 400 })
	}

	action.userJid = cleanJids(action.userJid)
	action.customLists = action.customLists.map(list =>
		proto.SyncActionValue.StatusPrivacyAction.CustomList.fromObject({ ...list, userJid: cleanJids(list.userJid) })
	)
	return action
}
