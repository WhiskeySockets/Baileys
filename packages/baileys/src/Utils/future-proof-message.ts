import type { proto } from 'protococktail'

/** The wrapper around the real content of a message, such as `ephemeralMessage`, if it has one (WAWebFutureproofProtoUtils) */
export const getFutureProofMessage = (
	message: proto.IMessage | null | undefined
): proto.Message.IFutureProofMessage | null | undefined => {
	return (
		message?.ephemeralMessage ||
		message?.viewOnceMessage ||
		message?.documentWithCaptionMessage ||
		message?.viewOnceMessageV2 ||
		message?.viewOnceMessageV2Extension ||
		message?.editedMessage ||
		message?.groupMentionedMessage ||
		message?.botInvokeMessage ||
		message?.lottieStickerMessage ||
		message?.associatedChildMessage ||
		message?.pollCreationOptionImageMessage ||
		message?.pollCreationMessageV4 ||
		message?.groupStatusMessage ||
		message?.groupStatusMessageV2 ||
		message?.limitSharingMessage ||
		message?.questionMessage ||
		message?.botForwardedMessage ||
		message?.questionReplyMessage ||
		message?.newsletterAdminProfileMessage ||
		message?.spoilerMessage ||
		message?.newsletterAdminProfileStatusMessage ||
		message?.newsletterScheduledMessage ||
		message?.acp2SettingMessage ||
		// sound stickers and sound sticker packs: wrapped so older clients skip them
		message?.audioStickerMessage ||
		message?.botGroupParticipantMessage ||
		message?.audioStickerPackMessage ||
		message?.forwardedInteractiveA2UiMessage
	)
}

/** Whether the message is view once media, inside any of the wrappers `normalizeMessageContent` removes */
export const isViewOnceContent = (message: proto.IMessage | null | undefined): boolean => {
	if (!message) return false
	if (message.viewOnceMessage || message.viewOnceMessageV2 || message.viewOnceMessageV2Extension) return true
	if (message.imageMessage?.viewOnce || message.videoMessage?.viewOnce || message.audioMessage?.viewOnce) return true
	return isViewOnceContent(getFutureProofMessage(message)?.message || message.deviceSentMessage?.message)
}

/** Puts content in a wrapper. The context info and the group key stay outside, where WhatsApp reads them */
export const wrapContent = (
	wrapper: 'documentWithCaptionMessage' | 'groupMentionedMessage',
	{ messageContextInfo, senderKeyDistributionMessage, ...content }: proto.IMessage
): proto.IMessage => ({
	[wrapper]: { message: content },
	...(messageContextInfo ? { messageContextInfo } : {}),
	...(senderKeyDistributionMessage ? { senderKeyDistributionMessage } : {})
})
