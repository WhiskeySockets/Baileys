import { Boom } from '@hapi/boom'
import { proto } from 'protococktail'
import type { WAMessage, WAMessageContent, WAMessageKey } from '../Types'
import { type BinaryNode, getBinaryNodeChild, isJidGroup } from '../WABinary'

/**
 * Most targets WA accepts in one status `<mentioned_users>` list
 * (WASmaxStatusPublishPostBroadcastStatusRPC, `REPEATED_CHILD(..., 1, 5)`)
 */
export const MAX_STATUS_MENTIONS = 5

/**
 * Content that refers to another message instead of being a post. WA Web sends these to a group
 * status as plain group messages with `<meta is_group_status="true">` (WAWebAddonSendProcess), so
 * they are never wrapped in `groupStatusMessageV2`.
 */
const UNWRAPPED_GROUP_STATUS_KEYS: ReadonlySet<keyof proto.IMessage> = new Set<keyof proto.IMessage>([
	'reactionMessage',
	'encReactionMessage',
	'protocolMessage',
	'pollUpdateMessage',
	'encCommentMessage',
	'commentMessage',
	'encEventResponseMessage',
	'secretEncryptedMessage',
	'keepInChatMessage',
	'pinInChatMessage',
	'senderKeyDistributionMessage',
	'groupStatusMessageV2',
	'groupStatusMessage'
])

/** Keys whose value is a `FutureProofMessage` wrapping the real content (view once, document with caption, ...) */
const FUTURE_PROOF_KEYS: ReadonlySet<keyof proto.IMessage> = new Set<keyof proto.IMessage>([
	'ephemeralMessage',
	'viewOnceMessage',
	'viewOnceMessageV2',
	'viewOnceMessageV2Extension',
	'documentWithCaptionMessage',
	'groupMentionedMessage',
	'limitSharingMessage'
])

/**
 * True when the message is an addon or protocol message that must not be wrapped as a group status
 * post. Looks inside future-proof wrappers, so `ephemeralMessage { protocolMessage }` counts as an addon.
 *
 * @param message - the content
 * @returns whether it must not be wrapped
 */
export const isGroupStatusAddon = (message: WAMessageContent): boolean =>
	(Object.keys(message) as (keyof proto.IMessage)[]).some(key => {
		const content = message[key]
		if (!content) {
			return false
		}

		if (UNWRAPPED_GROUP_STATUS_KEYS.has(key)) {
			return true
		}

		const inner = FUTURE_PROOF_KEYS.has(key) ? (content as proto.Message.IFutureProofMessage).message : undefined
		return !!inner && isGroupStatusAddon(inner)
	})

/**
 * Copy `message` with `contextInfo.isGroupStatus` set on its first content, looking through
 * future-proof wrappers such as `viewOnceMessage`. The caller's objects are not modified.
 */
const markGroupStatusContent = (message: WAMessageContent): WAMessageContent => {
	for (const key of Object.keys(message) as (keyof proto.IMessage)[]) {
		const content = message[key]
		if (key === 'conversation' || !content || typeof content !== 'object') {
			continue
		}

		if (FUTURE_PROOF_KEYS.has(key)) {
			const wrapper = content as proto.Message.IFutureProofMessage
			if (wrapper.message) {
				return { ...message, [key]: { ...wrapper, message: markGroupStatusContent(wrapper.message) } }
			}

			continue
		}

		const withContext = content as { contextInfo?: proto.IContextInfo | null }
		return {
			...message,
			[key]: { ...withContext, contextInfo: { ...(withContext.contextInfo || {}), isGroupStatus: true } }
		}
	}

	return message
}

/**
 * Wrap content as a group status post: `Message.groupStatusMessageV2 { message }`
 * (WAE2E field 103, unwrapped by WAWebE2EProtoParser). `messageContextInfo` stays on the outer
 * message, as WA Web does for `deviceSentMessage`. The inner content's `contextInfo.isGroupStatus`
 * (ContextInfo field 66) is set when the content carries a context info.
 *
 * Addons and protocol messages are returned unchanged.
 *
 * @param message - the content
 * @returns the wrapped content
 */
export const wrapGroupStatusMessage = (message: WAMessageContent): WAMessageContent => {
	if (isGroupStatusAddon(message)) {
		return message
	}

	const { messageContextInfo, ...rest } = message
	let inner: WAMessageContent = rest
	if (typeof inner.conversation === 'string') {
		inner.extendedTextMessage = { text: inner.conversation }
		delete inner.conversation
	}

	inner = markGroupStatusContent(inner)

	return {
		groupStatusMessageV2: { message: inner },
		...(messageContextInfo ? { messageContextInfo } : {})
	}
}

/**
 * Tells whether a message is wrapped as a group status.
 *
 * @param message - the content
 * @returns whether it is
 */
export const hasGroupStatusWrapper = (message: WAMessageContent | null | undefined) =>
	!!message?.groupStatusMessageV2?.message || !!message?.groupStatusMessage?.message

/**
 * True when the stanza itself marks a group status: a `<status>` stanza from a group
 * (WAWebCommsHandleMessagingStanza) or `<meta is_group_status="true">` (WAWebHandleMsgParser).
 * WA Web uses this stanza-level flag to pick the `status` delivery receipt class.
 *
 * @param node - the stanza
 * @returns whether it is a group status
 */
export const isGroupStatusStanza = (node: BinaryNode) => {
	if (!isJidGroup(node.attrs.from)) {
		return false
	}

	return node.tag === 'status' || getBinaryNodeChild(node, 'meta')?.attrs.is_group_status === 'true'
}

/**
 * Tells whether a message is a group status. A reaction or reply to one counts only if WhatsApp marked it as a group
 * status when it arrived.
 *
 * @param msg - the message
 * @returns whether it is
 */
export const isGroupStatusMessage = (msg: Pick<WAMessage, 'isGroupStatus' | 'message'>) =>
	msg.isGroupStatus === true || hasGroupStatusWrapper(msg.message)

/**
 * Build the notice sent to a target mentioned in a personal status. Groups get
 * `groupStatusMentionMessage` (WAE2E field 92), users `statusMentionMessage` (field 87), both
 * wrapping `protocolMessage { key, type: STATUS_MENTION_MESSAGE }`.
 *
 * @param statusKey - the status
 * @param target - who is mentioned
 * @returns the message content
 * @throws `Boom` 400 if the status has no ID
 */
export const generateStatusMentionMessage = (statusKey: WAMessageKey, target: string): WAMessageContent => {
	if (!statusKey.id) {
		throw new Boom('Status mention needs the status message ID', { statusCode: 400 })
	}

	const inner: proto.Message.IFutureProofMessage = {
		message: {
			protocolMessage: {
				key: { remoteJid: statusKey.remoteJid, fromMe: statusKey.fromMe, id: statusKey.id },
				type: proto.Message.ProtocolMessage.Type.STATUS_MENTION_MESSAGE
			}
		}
	}

	return isJidGroup(target) ? { groupStatusMentionMessage: inner } : { statusMentionMessage: inner }
}

/**
 * Gives the `<meta>` attributes to send with a status mention.
 *
 * @param target - who is mentioned
 * @returns the attributes
 */
export const getStatusMentionMetaAttrs = (target: string): Record<string, string> =>
	isJidGroup(target) ? { is_group_status_mention: 'true' } : { is_status_mention: 'true' }

/**
 * Reads the notice that someone mentioned you or a group in their status.
 *
 * @param message - the content
 * @returns the status, and whether a group was mentioned, or `undefined` if it isn't such a notice
 */
export const getStatusMention = (message: WAMessageContent | null | undefined) => {
	const group = message?.groupStatusMentionMessage?.message?.protocolMessage
	const user = message?.statusMentionMessage?.message?.protocolMessage
	const protocol = group || user
	if (protocol?.type !== proto.Message.ProtocolMessage.Type.STATUS_MENTION_MESSAGE) {
		return undefined
	}

	return { statusId: protocol.key?.id ?? undefined, statusKey: protocol.key ?? undefined, isGroupMention: !!group }
}
