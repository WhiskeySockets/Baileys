import { Boom } from '@hapi/boom'
import { proto } from 'protococktail'
import type { WAMessage } from '../Types'
import { areJidsSameUser, type BinaryNode, isJidGroup, isLidUser, isPnUser, jidNormalizedUser } from '../WABinary'
import { toNumber } from './generics'
import { extractMessageContent, normalizeMessageContent } from './messages'

/** the most messages WhatsApp takes in one report (WASmaxSpamIndividualReportRPC) */
export const MAX_REPORTED_MESSAGES = 210

/** WA Web's number for the kind of a message (WAWebSpamUtils.msgTypeToReportLocalMessageType) */
const getLocalMessageType = (content: proto.IMessage): number | undefined => {
	if (content.conversation || content.extendedTextMessage) return 8
	if (content.audioMessage) return content.audioMessage.ptt ? 47 : 1
	if (content.buttonsResponseMessage) return 6
	if (content.documentMessage) return 13
	if (content.eventMessage) return 15
	if (content.imageMessage) return 23
	if (content.interactiveMessage) return content.interactiveMessage.nativeFlowMessage ? 31 : 24
	if (content.listMessage) return 27
	if (content.listResponseMessage) return 28
	if (content.locationMessage || content.liveLocationMessage) return 29
	if (getPollCreation(content)) return 42
	if (content.ptvMessage) return 48
	if (content.stickerMessage) return 56
	if (content.stickerPackMessage) return 57
	if (content.contactMessage) return 60
	if (content.videoMessage) return 61
	return undefined
}

const getPollCreation = (content: proto.IMessage) =>
	content.pollCreationMessage ||
	content.pollCreationMessageV2 ||
	content.pollCreationMessageV3 ||
	content.pollCreationMessageV5 ||
	content.pollCreationMessageV6

/** removes what identifies a payment from a button (WAWebReportSpamJob.getSpamMessageProtobuf) */
const withoutPaymentDetails = (button: proto.Message.ButtonsMessage.IButton) => {
	const { nativeFlowInfo } = button
	if (!nativeFlowInfo) return button
	let params: Record<string, unknown>
	try {
		params = JSON.parse(nativeFlowInfo.paramsJson || '{}')
	} catch {
		// unreadable, so nothing can be taken out of it
		params = {}
	}

	delete params.reference_id
	delete params.total_amount
	return { ...button, nativeFlowInfo: { ...nativeFlowInfo, paramsJson: JSON.stringify(params) } }
}

/** the one-time code a button of a template copies or fills in (WAWebOTPHelper) */
const getOneTimeCode = (url: string | null | undefined): string | undefined => {
	if (!url || !URL.canParse(url)) return undefined
	const { hostname, pathname, searchParams } = new URL(url)
	if (!/(^|\.)whatsapp\.com$/.test(hostname) || !pathname.startsWith('/otp/')) return undefined
	return searchParams.get('code')?.replace(/^otp/, '') || undefined
}

/** a template as the text or media people see, without one-time codes, which WA Web replaces too */
const flattenTemplate = (content: proto.IMessage): proto.IMessage => {
	const { templateMessage } = content
	const flat = extractMessageContent(content)
	if (!templateMessage || !flat?.conversation) return flat ?? content

	const template =
		templateMessage.hydratedTemplate || templateMessage.hydratedFourRowTemplate || templateMessage.fourRowTemplate
	const buttons = template && 'hydratedButtons' in template ? (template.hydratedButtons ?? []) : []
	let conversation = flat.conversation
	for (const { urlButton } of buttons) {
		const code = getOneTimeCode(urlButton?.url)
		if (code) conversation = conversation.split(code).join('<code>')
	}

	return { conversation }
}

/** the content that goes into the report, without keys and secrets */
const sanitizeContent = (message: proto.IMessage): proto.IMessage => {
	const inner = message.editedMessage?.message ?? message
	const flat = normalizeMessageContent(inner)?.templateMessage ? flattenTemplate(inner) : inner
	const content = { ...flat }
	delete content.senderKeyDistributionMessage
	delete content.fastRatchetKeySenderKeyDistributionMessage
	if (content.buttonsMessage?.buttons) {
		content.buttonsMessage = {
			...content.buttonsMessage,
			buttons: content.buttonsMessage.buttons.map(withoutPaymentDetails)
		}
	}

	if (content.messageContextInfo) {
		content.messageContextInfo = { ...content.messageContextInfo }
		delete content.messageContextInfo.messageSecret
		delete content.messageContextInfo.deviceListMetadata
	}

	return content
}

export type ChatReport = {
	jid: string
	messages: WAMessage[]
	/** the name of the group, which a report of a group carries */
	subject?: string
	getMessageType: (message: proto.IMessage) => string
	getMediaType: (message: proto.IMessage) => string | undefined
}

const badRequest = (message: string) => new Boom(message, { statusCode: 400 })

const buildReportedMessage = (
	{ key, message, messageTimestamp }: WAMessage,
	{ jid, getMessageType, getMediaType }: ChatReport
): BinaryNode => {
	const isGroup = !!isJidGroup(jid)
	const { id, fromMe, remoteJid, remoteJidAlt } = key
	const inChat = isGroup
		? remoteJid === jid
		: areJidsSameUser(remoteJid ?? undefined, jid) || (!!remoteJidAlt && areJidsSameUser(remoteJidAlt, jid))
	if (!id || !inChat) throw badRequest('A reported message must be from the reported chat')
	if (fromMe) throw badRequest('Your own messages cannot be reported')

	const timestamp = toNumber(messageTimestamp)
	const participant = jidNormalizedUser(key.participant ?? undefined)
	if (!timestamp) throw badRequest(`Message ${id} has no timestamp`)
	if (isGroup && !participant) throw badRequest(`Message ${id} has no participant`)

	const content = message ? sanitizeContent(message) : undefined
	const visible = extractMessageContent(content)
	const localType = visible && getLocalMessageType(visible)
	if (!content || !visible || localType === undefined) {
		throw badRequest(`Message ${id} has no content that can be reported`)
	}

	const stanzaType = getMessageType(content)
	const type = stanzaType === 'text' || stanzaType === 'poll' ? stanzaType : 'media'
	const mediatype = getMediaType(content)
	const children: BinaryNode[] = [
		{
			tag: 'raw',
			attrs: { v: '2', ...(mediatype && { mediatype }), local_message_type: localType.toString() },
			content: proto.Message.encode(content).finish()
		}
	]
	if (type === 'poll') {
		const isImage = getPollCreation(visible)?.pollContentType === proto.Message.PollContentType.IMAGE
		children.push({ tag: 'meta', attrs: { polltype: 'creation', contenttype: isImage ? 'image' : 'text' } })
	}

	return {
		tag: 'message',
		attrs: {
			from: jid,
			...(isGroup && { participant, participant_type: 'original_sender' }),
			t: timestamp.toString(),
			id,
			type,
			...(message?.editedMessage && { edit: '1' })
		},
		content: children
	}
}

/** checks what can be reported: a person or a group */
export const readReportedJid = (jid: string): string => {
	const reported = jidNormalizedUser(jid)
	if (!isJidGroup(reported) && !isPnUser(reported) && !isLidUser(reported)) {
		throw badRequest(`Only people and groups can be reported: ${jid}`)
	}

	return reported
}

/** builds the report WA Web sends from the info of a contact or group (WAWebReportSpamJob) */
export const buildChatReport = (report: ChatReport): BinaryNode => {
	const { jid, messages, subject } = report
	if (messages.length > MAX_REPORTED_MESSAGES) {
		throw badRequest(`A report takes up to ${MAX_REPORTED_MESSAGES} messages`)
	}

	const isGroup = !!isJidGroup(jid)
	return {
		tag: 'spam_list',
		attrs: {
			spam_flow: isGroup ? 'group_info_report' : 'account_info_report',
			jid,
			...(isGroup && subject !== undefined && { subject })
		},
		content: messages.map(message => buildReportedMessage(message, report))
	}
}
