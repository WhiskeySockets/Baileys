import { Boom } from '@hapi/boom'
import { proto } from 'protococktail'
import type { WAMessage } from '../Types'
import { type BinaryNode, isJidGroup, isLidUser, isPnUser, jidNormalizedUser } from '../WABinary'
import { toNumber } from './generics'
import { extractMessageContent, normalizeMessageContent } from './messages'

/** the most messages WhatsApp takes in one report (WASmaxSpamIndividualReportRPC) */
export const MAX_REPORTED_MESSAGES = 210

/**
 * The content a report can carry, with WA Web's number for its kind (WAWebSpamUtils.msgTypeToReportLocalMessageType).
 * Buttons have the number of the text or media they show.
 */
const REPORTED_CONTENT = {
	conversation: 8,
	extendedTextMessage: 8,
	audioMessage: 1,
	buttonsMessage: 8,
	buttonsResponseMessage: 6,
	documentMessage: 13,
	eventMessage: 15,
	imageMessage: 23,
	interactiveMessage: 24,
	listMessage: 27,
	listResponseMessage: 28,
	locationMessage: 29,
	liveLocationMessage: 29,
	pollCreationMessage: 42,
	pollCreationMessageV2: 42,
	pollCreationMessageV3: 42,
	pollCreationMessageV5: 42,
	pollCreationMessageV6: 42,
	ptvMessage: 48,
	stickerMessage: 56,
	stickerPackMessage: 57,
	contactMessage: 60,
	videoMessage: 61
} satisfies { [field in keyof proto.IMessage]: number }

const getReportedField = (content: proto.IMessage | undefined) =>
	(Object.keys(REPORTED_CONTENT) as (keyof typeof REPORTED_CONTENT)[]).find(field => content?.[field])

const getLocalMessageType = (content: proto.IMessage): number | undefined => {
	const field = getReportedField(content)
	if (content.audioMessage?.ptt) return 47
	if (content.interactiveMessage?.nativeFlowMessage) return 31
	return field && REPORTED_CONTENT[field]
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
	// stays empty for anything but an object, as nothing can be taken out of that
	let params: Record<string, unknown> = {}
	try {
		const parsed: unknown = JSON.parse(nativeFlowInfo.paramsJson || '{}')
		if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) params = { ...parsed }
	} catch {
		// not JSON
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

/** what a report says about where a message came from; everything else, such as a quoted message, stays out */
const REPORTED_CONTEXT = new Set([
	'isForwarded',
	'forwardingScore',
	'mentionedJid',
	'groupMentions',
	'externalAdReply',
	'forwardedNewsletterMessageInfo'
])
/** secrets of the chat. The key of reported media stays, as in WA Web, or WhatsApp could not see the media. */
const SECRETS = new Set(['messageContextInfo', 'messageSecret', 'encKey', 'quotedMessage'])

/** copies content without its secrets, at any depth */
const withoutSecrets = (value: unknown): unknown => {
	if (Array.isArray(value)) return value.map(withoutSecrets)
	// bytes and 64-bit numbers have no fields of their own
	if (!value || typeof value !== 'object' || value instanceof Uint8Array || 'low' in value) return value
	const fields = Object.entries(value).filter(([field]) => !SECRETS.has(field))
	return Object.fromEntries(
		fields.map(([field, inner]) => {
			if (field !== 'contextInfo' || !inner) return [field, withoutSecrets(inner)]
			return [field, Object.fromEntries(Object.entries(inner).filter(([name]) => REPORTED_CONTEXT.has(name)))]
		})
	)
}

/**
 * The content that goes into the report. It is built from the one field that people see, taken out of its wrappers,
 * so keys and secrets next to it stay out (WAWebReportUtils builds it from the shown message too).
 */
const getReportedContent = (message: proto.IMessage | null | undefined): proto.IMessage | undefined => {
	const inner = normalizeMessageContent(message)
	const flat = inner?.templateMessage ? flattenTemplate(inner) : inner
	const field = getReportedField(flat)
	if (!flat || !field) return undefined

	const content = withoutSecrets({ [field]: flat[field] }) as proto.IMessage
	if (content.buttonsMessage?.buttons) {
		content.buttonsMessage.buttons = content.buttonsMessage.buttons.map(withoutPaymentDetails)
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
	// with the domain: a LID, a phone number and a group can have the same digits
	const inChat = [remoteJid, remoteJidAlt].some(chat => jidNormalizedUser(chat ?? undefined) === jid)
	if (!id || !inChat) throw badRequest('A reported message must be from the reported chat')
	if (fromMe) throw badRequest('Your own messages cannot be reported')

	const timestamp = toNumber(messageTimestamp)
	const participant = jidNormalizedUser(key.participant ?? undefined)
	if (!timestamp) throw badRequest(`Message ${id} has no timestamp`)
	if (isGroup && !participant) throw badRequest(`Message ${id} has no participant`)

	const content = getReportedContent(message)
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
