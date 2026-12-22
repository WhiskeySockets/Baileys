import { proto } from 'protococktail'
import type { GroupMetadata, GroupParticipant, SignalRepositoryWithLIDStore, SocketConfig, WAMessage } from '../Types'
import { isHostedLidUser, isHostedPnUser, isJidGroup, isLidUser, isPnUser, jidDecode } from '../WABinary'
import type { ILogger } from './logger'
import { normalizeMessageContent } from './messages'

/** what members may still send while only admins can send messages */
const MEMBER_CONTENT = new Set<string>([
	'senderKeyDistributionMessage',
	'fastRatchetKeySenderKeyDistributionMessage',
	'reactionMessage',
	'encReactionMessage',
	'pollUpdateMessage',
	'encEventResponseMessage',
	'protocolMessage'
])

/** members reply to community announcements with comments */
const COMMENT_CONTENT = new Set<string>(['commentMessage', 'encCommentMessage'])

const isMemberContent = (message: WAMessage, metadata: GroupMetadata) => {
	const content = normalizeMessageContent(message.message)
	if (!content) {
		return true
	}

	// an edit carries new text, and WA Web only lets those who can send edit (WAWebMsgActionCapability)
	if (content.protocolMessage?.type === proto.Message.ProtocolMessage.Type.MESSAGE_EDIT) {
		return false
	}

	// check every field, so an allowed one can't be used to carry another one along
	return Object.entries(content).every(
		([key, value]) =>
			!value ||
			(key !== 'conversation' && !key.includes('Message')) ||
			MEMBER_CONTENT.has(key) ||
			(metadata.isCommunityAnnounce && COMMENT_CONTENT.has(key))
	)
}

type UserIds = { lid?: string; pn?: string }

const collectUserIds = (...jids: (string | null | undefined)[]) => {
	const ids: UserIds = {}
	for (const jid of jids) {
		if (!jid) continue
		if (isLidUser(jid) || isHostedLidUser(jid)) {
			ids.lid ||= jidDecode(jid)?.user
		} else if (isPnUser(jid) || isHostedPnUser(jid)) {
			ids.pn ||= jidDecode(jid)?.user
		}
	}

	return ids
}

const isAdmin = ({ admin, isAdmin, isSuperAdmin }: GroupParticipant) => !!(admin || isAdmin || isSuperAdmin)

const isSameUser = (a: UserIds, b: UserIds) => (!!a.lid && a.lid === b.lid) || (!!a.pn && a.pn === b.pn)

const canCompare = (a: UserIds, b: UserIds) => (!!a.lid && !!b.lid) || (!!a.pn && !!b.pn)

/**
 * Makes the check behind `dropNonAdminMessages`. It resolves to `true` only when the cached metadata shows
 * that the group is admin-only and the sender isn't an admin. With missing or incomplete metadata the message stays.
 */
export const makeNonAdminMessageCheck = (
	{ dropNonAdminMessages, cachedGroupMetadata }: Pick<SocketConfig, 'dropNonAdminMessages' | 'cachedGroupMetadata'>,
	lidMapping: Pick<SignalRepositoryWithLIDStore['lidMapping'], 'getLIDForPN' | 'getPNForLID'>,
	logger: ILogger
) => {
	return async (message: WAMessage): Promise<boolean> => {
		const { remoteJid, participant, participantAlt, fromMe } = message.key
		if (!dropNonAdminMessages || fromMe || !participant || !remoteJid || !isJidGroup(remoteJid)) {
			return false
		}

		try {
			const metadata = await cachedGroupMetadata(remoteJid)
			if (!metadata?.announce || isMemberContent(message, metadata)) {
				return false
			}

			const admins = metadata.participants.filter(isAdmin).map(p => collectUserIds(p.id, p.lid, p.phoneNumber))
			if (!admins.length) {
				return false
			}

			let sender = collectUserIds(participant, participantAlt)
			if (!admins.every(admin => canCompare(admin, sender))) {
				const alt = sender.lid ? await lidMapping.getPNForLID(participant) : await lidMapping.getLIDForPN(participant)
				sender = collectUserIds(participant, participantAlt, alt)
			}

			return admins.every(admin => canCompare(admin, sender) && !isSameUser(admin, sender))
		} catch (error) {
			logger.warn({ error, key: message.key }, 'failed to check the sender against the cached group admins')
			return false
		}
	}
}
