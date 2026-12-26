import { proto } from 'protococktail'
import type { ChatMutation, QuickReply } from '../Types'

/**
 * Picks the quick replies out of decrypted app-state mutations.
 *
 * @param mutations - the mutations of the `regular` collection
 * @param includeDeleted - keep replies that were deleted
 * @returns the quick replies
 */
export const parseQuickReplies = (mutations: Iterable<ChatMutation>, includeDeleted = false): QuickReply[] => {
	const replies: QuickReply[] = []
	for (const mutation of mutations) {
		if (mutation.index[0] !== 'quick_reply') continue
		const action = mutation.syncAction.value?.quickReplyAction
		if (!action) continue
		const deleted = !!action.deleted || mutation.operation === proto.SyncdMutation.SyncdOperation.REMOVE
		if (deleted && !includeDeleted) continue
		replies.push({
			shortcut: action.shortcut || '',
			message: action.message || '',
			timestamp: mutation.index[1] || '',
			keywords: action.keywords || [],
			count: action.count || 0,
			associatedLabelIds: action.associatedLabelIds || [],
			deleted
		})
	}

	return replies
}
