import { Boom } from '@hapi/boom'
import { proto } from 'protococktail'
import type {
	ButtonsHeader,
	InteractiveHeader,
	InteractiveMessageOptions,
	InteractiveResponse,
	ListOptions,
	ListSection,
	NativeFlowBottomSheet,
	NativeFlowButton,
	NativeFlowOffer,
	NativeFlowResponseOptions,
	ReplyButton,
	ReplyButtonsOptions,
	TemplateButton,
	TemplateOptions,
	WAMediaUpload,
	WAMessage,
	WAMessageContent
} from '../Types'
import type { BinaryNode } from '../WABinary'
import type { ILogger } from './logger'

/**
 * Native flow name for a button name, as WA Web maps it
 * (WAWebBizTemplateAndInteractiveMessagesUtils.getNativeFlowNameByButtonName).
 */
const BUTTON_NAME_TO_NATIVE_FLOW: { readonly [name: string]: string } = {
	offer_payment_account: 'offer_payment_account',
	review_and_pay: 'order_details',
	payment_info: 'payment_info',
	br_payment_state: 'br_payment_state',
	review_order: 'order_status',
	order_status: 'order_status',
	payment_status: 'payment_status',
	payment_method: 'payment_method',
	open_webview: 'message_with_link',
	message_with_link_status: 'message_with_link_status',
	cta_url: 'cta_url',
	cta_call: 'cta_call',
	quick_reply: 'quick_reply',
	catalog_message: 'catalog_message',
	cta_catalog: 'cta_catalog',
	cta_copy: 'cta_copy',
	galaxy_message: 'galaxy_message',
	payment_reminder: 'payment_reminder',
	booking_confirmation: 'booking_confirmation',
	booking_status: 'booking_confirmation',
	call_permission_request: 'call_permission_request',
	payment_request: 'payment_request',
	api_signup: 'api_signup',
	inapp_signup: 'inapp_signup',
	cta_app: 'cta_app',
	form_message: 'form_message'
}

/** The `<biz>` flow name that accepts any button set on the receiving side */
const MIXED_NATIVE_FLOW = 'mixed'

const MAX_QUICK_REPLY_BUTTONS = 10
const MAX_CTA_BUTTONS = 3

/** Uploads one media item and returns the message content holding it */
export type InteractiveMediaPreparer = (
	media:
		| { image: WAMediaUpload }
		| { video: WAMediaUpload }
		| { audio: WAMediaUpload }
		| { document: WAMediaUpload; mimetype: string; fileName?: string }
) => Promise<WAMessageContent>

const withIcon = (params: Record<string, unknown>, icon?: string) =>
	icon ? { ...params, icon: icon.toUpperCase() } : params

/** Builds the `messageParamsJson` for an offer and bottom sheet option */
export const buildNativeFlowMessageParams = (
	buttons: NativeFlowButton[],
	offer?: NativeFlowOffer,
	bottomSheet?: NativeFlowBottomSheet,
	messageParamsJson?: string
): string | undefined => {
	if (!offer && !bottomSheet) {
		return messageParamsJson
	}

	if (messageParamsJson) {
		throw new Boom('Set either offer/bottomSheet or messageParamsJson, not both', { statusCode: 400 })
	}

	return JSON.stringify({
		...(offer
			? {
					limited_time_offer: {
						text: offer.text,
						...(offer.url ? { url: offer.url } : {}),
						...(offer.code ? { copy_code: offer.code } : {}),
						...(offer.expiration ? { expiration_time: offer.expiration } : {})
					}
				}
			: {}),
		...(bottomSheet
			? {
					bottom_sheet: {
						in_thread_buttons_limit: 1,
						divider_indices: buttons.map((_, index) => index),
						...(bottomSheet.listTitle ? { list_title: bottomSheet.listTitle } : {}),
						button_title: bottomSheet.buttonTitle
					}
				}
			: {})
	})
}

/** Builds the proto of one native flow button */
export const buildNativeFlowButton = (
	button: NativeFlowButton
): proto.Message.InteractiveMessage.NativeFlowMessage.INativeFlowButton => {
	if (!('type' in button)) {
		return {
			name: button.name,
			buttonParamsJson: button.buttonParamsJson ?? JSON.stringify(button.params ?? {})
		}
	}

	switch (button.type) {
		case 'quick_reply':
			return {
				name: 'quick_reply',
				buttonParamsJson: JSON.stringify(withIcon({ display_text: button.text, id: button.id }, button.icon))
			}
		case 'cta_url':
			return {
				name: 'cta_url',
				buttonParamsJson: JSON.stringify(
					withIcon(
						{
							display_text: button.text,
							url: button.url,
							...(button.merchantUrl ? { merchant_url: button.merchantUrl } : {}),
							...(button.webviewInteraction ? { webview_interaction: true } : {})
						},
						button.icon
					)
				)
			}
		case 'cta_call':
			return {
				name: 'cta_call',
				buttonParamsJson: JSON.stringify(
					withIcon({ display_text: button.text, phone_number: button.phoneNumber }, button.icon)
				)
			}
		case 'cta_copy':
			return {
				name: 'cta_copy',
				buttonParamsJson: JSON.stringify(withIcon({ display_text: button.text, copy_code: button.code }, button.icon))
			}
		case 'single_select':
			if (!button.sections.some(section => section.rows.length)) {
				throw new Boom('single_select needs at least one row', { statusCode: 400 })
			}

			return {
				name: 'single_select',
				buttonParamsJson: JSON.stringify(
					withIcon(
						{
							title: button.title,
							sections: button.sections.map(section => ({
								title: section.title,
								...(section.highlightLabel ? { highlight_label: section.highlightLabel } : {}),
								rows: section.rows.map(row => ({
									header: row.header ?? '',
									title: row.title,
									description: row.description ?? '',
									id: row.id
								}))
							}))
						},
						button.icon
					)
				)
			}
		case 'send_location':
			return {
				name: 'send_location',
				buttonParamsJson: JSON.stringify(withIcon(button.text ? { display_text: button.text } : {}, button.icon))
			}
	}
}

/**
 * Logs when buttons break the grouping WhatsApp requires: quick replies only (up to 10) or
 * call-to-action buttons only (up to 3). WA Web does not render a message that breaks it
 * (WAWebBizTemplateAndInteractiveMessagesUtils.buttonsViolateButtonImprovementsConstraints).
 */
const checkNativeFlowButtonGrouping = (
	buttons: proto.Message.InteractiveMessage.NativeFlowMessage.INativeFlowButton[],
	logger?: ILogger
) => {
	const first = buttons[0]
	if (!first) {
		return
	}

	const firstIsQuickReply = first.name === 'quick_reply'
	const max = firstIsQuickReply ? MAX_QUICK_REPLY_BUTTONS : MAX_CTA_BUTTONS
	const mixed = buttons.some(b => (b.name === 'quick_reply') !== firstIsQuickReply)
	if (mixed || buttons.length > max) {
		logger?.warn(
			{ count: buttons.length, max, mixed },
			'native flow buttons break WhatsApp grouping rules; recipients may not see this message'
		)
	}
}

const buildInteractiveHeader = async (
	header: InteractiveHeader,
	prepareMedia: InteractiveMediaPreparer
): Promise<proto.Message.InteractiveMessage.IHeader> => {
	const media = [header.image, header.video, header.document, header.location, header.product].filter(
		m => m !== undefined
	)
	if (media.length > 1) {
		throw new Boom('An interactive header can carry only one of image, video, document, location or product', {
			statusCode: 400
		})
	}

	const result: proto.Message.InteractiveMessage.IHeader = {
		title: header.title,
		subtitle: header.subtitle,
		hasMediaAttachment: media.length === 1
	}

	if (header.image) {
		result.imageMessage = (await prepareMedia({ image: header.image })).imageMessage
	} else if (header.video) {
		result.videoMessage = (await prepareMedia({ video: header.video })).videoMessage
	} else if (header.document) {
		if (!header.mimetype) {
			throw new Boom('A document header needs a mimetype', { statusCode: 400 })
		}

		result.documentMessage = (
			await prepareMedia({ document: header.document, mimetype: header.mimetype, fileName: header.fileName })
		).documentMessage
	} else if (header.location) {
		result.locationMessage = header.location
	} else if (header.product) {
		if (!header.businessOwnerJid) {
			throw new Boom('A product header needs a businessOwnerJid', { statusCode: 400 })
		}

		const { imageMessage } = await prepareMedia({ image: header.product.productImage })
		result.productMessage = proto.Message.ProductMessage.create({
			businessOwnerJid: header.businessOwnerJid,
			product: { ...header.product, productImage: imageMessage }
		})
	} else if (header.jpegThumbnail) {
		result.jpegThumbnail = header.jpegThumbnail
	}

	return result
}

/** Builds an `interactiveMessage` the way WA Web expects to render it */
export const buildInteractiveMessage = async (
	options: InteractiveMessageOptions,
	prepareMedia: InteractiveMediaPreparer,
	logger?: ILogger
): Promise<proto.Message.IInteractiveMessage> => {
	const modes = [options.nativeFlow, options.carousel, options.collection, options.shop].filter(m => m !== undefined)
	if (modes.length !== 1) {
		throw new Boom('Set exactly one of interactive.nativeFlow, carousel, collection or shop', { statusCode: 400 })
	}

	if (options.footer && options.footerAudio) {
		throw new Boom('Set either interactive.footer or interactive.footerAudio, not both', { statusCode: 400 })
	}

	const message: proto.Message.IInteractiveMessage = {}
	if (options.header) {
		message.header = await buildInteractiveHeader(options.header, prepareMedia)
	}

	if (options.body !== undefined) {
		message.body = { text: options.body }
	}

	if (options.footer !== undefined) {
		message.footer = { text: options.footer }
	} else if (options.footerAudio) {
		message.footer = {
			audioMessage: (await prepareMedia({ audio: options.footerAudio })).audioMessage,
			hasMediaAttachment: true
		}
	}

	if (options.collection) {
		message.collectionMessage = { ...options.collection, messageVersion: 1 }
	} else if (options.shop) {
		message.shopStorefrontMessage = { surface: options.shop.surface, id: options.shop.id, messageVersion: 1 }
	} else if (options.nativeFlow) {
		const buttons = options.nativeFlow.buttons.map(buildNativeFlowButton)
		checkNativeFlowButtonGrouping(buttons, logger)
		message.nativeFlowMessage = {
			buttons,
			messageParamsJson: buildNativeFlowMessageParams(
				options.nativeFlow.buttons,
				options.nativeFlow.offer,
				options.nativeFlow.bottomSheet,
				options.nativeFlow.messageParamsJson
			),
			// WA Web shows a placeholder unless messageVersion is set and <= 1
			messageVersion: options.nativeFlow.messageVersion ?? 1
		}
	} else if (options.carousel) {
		const { cards } = options.carousel
		if (!cards.length) {
			throw new Boom('A carousel needs at least one card', { statusCode: 400 })
		}

		message.carouselMessage = {
			cards: await Promise.all(
				cards.map(async card => {
					const header = await buildInteractiveHeader(card.header, prepareMedia)
					if (!header.imageMessage && !header.videoMessage && !header.productMessage) {
						throw new Boom('Each carousel card needs an image, video or product header', { statusCode: 400 })
					}

					if (card.footer && card.footerAudio) {
						throw new Boom('Set either card.footer or card.footerAudio, not both', { statusCode: 400 })
					}

					const buttons = card.buttons.map(buildNativeFlowButton)
					checkNativeFlowButtonGrouping(buttons, logger)
					return {
						header,
						body: card.body !== undefined ? { text: card.body } : undefined,
						footer:
							card.footer !== undefined
								? { text: card.footer }
								: card.footerAudio
									? {
											audioMessage: (await prepareMedia({ audio: card.footerAudio })).audioMessage,
											hasMediaAttachment: true
										}
									: undefined,
						nativeFlowMessage: {
							buttons,
							messageParamsJson: buildNativeFlowMessageParams(card.buttons, card.offer, card.bottomSheet),
							messageVersion: 1
						}
					}
				})
			),
			carouselCardType: options.carousel.cardType,
			messageVersion: options.carousel.messageVersion ?? 1
		}
	}

	return message
}

type HeaderMedia = Pick<
	proto.Message.IButtonsMessage,
	'imageMessage' | 'videoMessage' | 'documentMessage' | 'locationMessage'
>

const buildHeaderMedia = async (
	header: ButtonsHeader,
	prepareMedia: InteractiveMediaPreparer
): Promise<{ type: keyof typeof proto.Message.ButtonsMessage.HeaderType; media: HeaderMedia } | undefined> => {
	const count = [header.image, header.video, header.document, header.location].filter(m => m !== undefined).length
	if (count > 1) {
		throw new Boom('A header can carry only one of image, video, document or location', { statusCode: 400 })
	}

	if (header.image) {
		return { type: 'IMAGE', media: { imageMessage: (await prepareMedia({ image: header.image })).imageMessage } }
	}

	if (header.video) {
		return { type: 'VIDEO', media: { videoMessage: (await prepareMedia({ video: header.video })).videoMessage } }
	}

	if (header.document) {
		if (!header.mimetype) {
			throw new Boom('A document header needs a mimetype', { statusCode: 400 })
		}

		const { documentMessage } = await prepareMedia({
			document: header.document,
			mimetype: header.mimetype,
			fileName: header.fileName
		})
		return { type: 'DOCUMENT', media: { documentMessage } }
	}

	if (header.location) {
		return { type: 'LOCATION', media: { locationMessage: header.location } }
	}

	return undefined
}

/** Builds a `buttonsMessage` with reply buttons */
export const buildButtonsMessage = async (
	options: ReplyButtonsOptions,
	prepareMedia: InteractiveMediaPreparer
): Promise<proto.Message.IButtonsMessage> => {
	const message: proto.Message.IButtonsMessage = {
		contentText: options.body,
		footerText: options.footer,
		buttons: buildReplyButtons(options.buttons),
		// WA Web shows nothing for a buttons message whose headerType is UNKNOWN
		headerType: proto.Message.ButtonsMessage.HeaderType.EMPTY
	}
	const header = options.header && (await buildHeaderMedia(options.header, prepareMedia))
	if (header) {
		Object.assign(message, header.media)
		message.headerType = proto.Message.ButtonsMessage.HeaderType[header.type]
	} else if (options.header?.title) {
		message.text = options.header.title
		message.headerType = proto.Message.ButtonsMessage.HeaderType.TEXT
	}

	return message
}

/** Builds a `templateMessage` with a hydrated four-row template */
export const buildTemplateMessage = async (
	options: TemplateOptions,
	prepareMedia: InteractiveMediaPreparer
): Promise<proto.Message.ITemplateMessage> => {
	const template: proto.Message.TemplateMessage.IHydratedFourRowTemplate = {
		hydratedContentText: options.body,
		hydratedFooterText: options.footer,
		hydratedButtons: buildTemplateButtons(options.buttons),
		templateId: options.templateId
	}
	const header = options.header && (await buildHeaderMedia(options.header, prepareMedia))
	if (header) {
		Object.assign(template, header.media)
	} else if (options.header?.title) {
		template.hydratedTitleText = options.header.title
	}

	// WA Web reads hydratedTemplate first and falls back to hydratedFourRowTemplate
	return { hydratedTemplate: template, hydratedFourRowTemplate: template, templateId: options.templateId }
}

/** Builds a single-select `listMessage` */
export const buildListMessage = (options: ListOptions): proto.Message.IListMessage => ({
	title: options.title,
	description: options.body,
	buttonText: options.buttonText,
	footerText: options.footer,
	listType: proto.Message.ListMessage.ListType.SINGLE_SELECT,
	sections: buildListSections(options.sections)
})

/** Builds `buttonsMessage.buttons` from reply buttons */
export const buildReplyButtons = (buttons: ReplyButton[]): proto.Message.ButtonsMessage.IButton[] => {
	if (!buttons.length) {
		throw new Boom('buttons must not be empty', { statusCode: 400 })
	}

	return buttons.map(button => {
		if ('type' in button && button.type === 'single_select') {
			return {
				buttonText: { displayText: button.text },
				nativeFlowInfo: {
					name: 'single_select',
					paramsJson: JSON.stringify({
						title: button.text,
						sections: button.sections.map(section => ({
							title: section.title,
							...(section.highlightLabel ? { highlight_label: section.highlightLabel } : {}),
							rows: section.rows.map(row => ({
								header: row.header ?? '',
								title: row.title,
								description: row.description ?? '',
								id: row.id
							}))
						}))
					})
				},
				type: proto.Message.ButtonsMessage.Button.Type.NATIVE_FLOW
			}
		}

		if ('name' in button && 'paramsJson' in button) {
			return {
				...(button.text ? { buttonText: { displayText: button.text } } : {}),
				nativeFlowInfo: { name: button.name, paramsJson: button.paramsJson },
				type: proto.Message.ButtonsMessage.Button.Type.NATIVE_FLOW
			}
		}

		return 'text' in button && 'id' in button
			? {
					buttonId: button.id,
					buttonText: { displayText: button.text },
					type: proto.Message.ButtonsMessage.Button.Type.RESPONSE
				}
			: { type: proto.Message.ButtonsMessage.Button.Type.RESPONSE, ...button }
	})
}

/** Builds `hydratedButtons` from template buttons */
export const buildTemplateButtons = (buttons: TemplateButton[]): proto.IHydratedTemplateButton[] => {
	if (!buttons.length) {
		throw new Boom('templateButtons must not be empty', { statusCode: 400 })
	}

	return buttons.map((button, index) => {
		if (!('type' in button)) {
			return { index, ...button }
		}

		switch (button.type) {
			case 'quick_reply':
				return { index, quickReplyButton: { displayText: button.text, id: button.id } }
			case 'url':
				return { index, urlButton: { displayText: button.text, url: button.url } }
			case 'call':
				return { index, callButton: { displayText: button.text, phoneNumber: button.phoneNumber } }
		}
	})
}

/** Builds `listMessage.sections` from list sections */
export const buildListSections = (sections: ListSection[]): proto.Message.ListMessage.ISection[] => {
	if (!sections.some(section => section.rows.length)) {
		throw new Boom('A list needs at least one row', { statusCode: 400 })
	}

	return sections.map(section => ({
		title: section.title,
		rows: section.rows.map(row =>
			'id' in row
				? { rowId: row.id, title: row.title, description: row.description }
				: { rowId: row.rowId, title: row.title, description: row.description }
		)
	}))
}

/** Builds an `interactiveResponseMessage` answering a native flow */
export const buildNativeFlowResponse = (
	options: NativeFlowResponseOptions
): proto.Message.IInteractiveResponseMessage => ({
	body: { text: options.body ?? '' },
	nativeFlowResponseMessage: {
		name: options.name,
		paramsJson: options.paramsJson ?? JSON.stringify(options.params ?? {}),
		version: options.version ?? 1
	}
})

/**
/** Own keys only, so a button named like an Object.prototype member (`constructor`) maps to `mixed` */
const nativeFlowByButtonName = (name: string | null | undefined) =>
	name && Object.prototype.hasOwnProperty.call(BUTTON_NAME_TO_NATIVE_FLOW, name)
		? BUTTON_NAME_TO_NATIVE_FLOW[name]!
		: MIXED_NATIVE_FLOW

/**
 * Native flow name WA Web derives from a message (WAWebE2EProtoUtils.getBizNativeFlowName):
 * the flow of the first native flow button, or `mixed` for an interactive message without buttons.
 * Buttons WA Web does not know (such as `single_select`) map to `mixed`, which receivers accept
 * for any button.
 */
export const getNativeFlowName = (content: WAMessageContent | null | undefined): string | undefined => {
	const interactive = content?.interactiveMessage || content?.templateMessage?.interactiveMessageTemplate
	const buttons = interactive?.nativeFlowMessage?.buttons
	if (buttons?.length) {
		return nativeFlowByButtonName(buttons[0]!.name)
	}

	const legacyButtons = content?.buttonsMessage?.buttons
	if (legacyButtons?.length === 1 && legacyButtons[0]!.nativeFlowInfo?.name) {
		return nativeFlowByButtonName(legacyButtons[0]!.nativeFlowInfo.name)
	}

	if (interactive && !interactive.shopStorefrontMessage) {
		return MIXED_NATIVE_FLOW
	}

	return undefined
}

const unwrap = (content: WAMessageContent | null | undefined) => {
	for (let i = 0; i < 5 && content; i++) {
		const inner =
			content.ephemeralMessage ||
			content.viewOnceMessage ||
			content.viewOnceMessageV2 ||
			content.viewOnceMessageV2Extension ||
			content.documentWithCaptionMessage ||
			content.spoilerMessage ||
			content.lottieStickerMessage ||
			content.deviceSentMessage
		if (!inner?.message) {
			break
		}

		content = inner.message
	}

	return content
}

/**
 * `<biz>` for legacy buttons and lists. The phone apps only render these from a hosted business
 * sender, so the node carries the hosting attributes and a third-party `<quality_control>`.
 * Recipients see a "this business uses a secure service from Meta" notice in the chat.
 */
const hostedBizNode = (child: BinaryNode): BinaryNode => ({
	tag: 'biz',
	attrs: { actual_actors: '2', host_storage: '2', privacy_mode_ts: String(Math.floor(Date.now() / 1000)) },
	content: [child, { tag: 'quality_control', attrs: { source_type: 'third_party' } }]
})

/**
 * The `<biz>` child WhatsApp requires on an outgoing buttons, list or interactive message.
 * Receivers drop a list or buttons message without it, and ignore native flow buttons whose
 * flow name does not match it. Legacy buttons and lists are sent as from a hosted business,
 * the only form the phone apps render. Returns `undefined` for every other message.
 */
export const getBizNodeForMessage = (message: WAMessageContent | null | undefined): BinaryNode | undefined => {
	const content = unwrap(message)
	if (!content) {
		return undefined
	}

	if (content.listMessage) {
		return hostedBizNode({ tag: 'list', attrs: { type: 'product_list', v: '2' } })
	}

	const nativeFlowName = getNativeFlowName(content)
	if (nativeFlowName) {
		return {
			tag: 'biz',
			attrs: {},
			content: [
				{
					tag: 'interactive',
					attrs: { type: 'native_flow', v: '1' },
					content: [{ tag: 'native_flow', attrs: { name: nativeFlowName } }]
				}
			]
		}
	}

	if (content.buttonsMessage) {
		return hostedBizNode({
			tag: 'interactive',
			attrs: { type: 'native_flow', v: '1' },
			content: [{ tag: 'native_flow', attrs: { v: '9', name: MIXED_NATIVE_FLOW } }]
		})
	}

	return undefined
}

/** Whether a message needs a `<biz>` node when relayed */
export const shouldIncludeBizBinaryNode = (message: WAMessageContent | null | undefined): boolean =>
	!!getBizNodeForMessage(message)

/** The `<biz>` node for a message, or `undefined` when it needs none */
export const getBizBinaryNode = (message: WAMessageContent | null | undefined): BinaryNode | undefined =>
	getBizNodeForMessage(message)

const isWebMessageInfo = (value: proto.IWebMessageInfo | WAMessageContent): value is proto.IWebMessageInfo =>
	'key' in value || 'message' in value

/**
 * Reads the choice a user made on buttons, a list, a template, a carousel or a native flow.
 * Accepts a full message from `messages.upsert` or its `message` content.
 * Returns `undefined` when the message is not such a reply.
 */
export const getInteractiveResponse = (
	message: WAMessage | proto.IWebMessageInfo | WAMessageContent | null | undefined
): InteractiveResponse | undefined => {
	if (!message) {
		return undefined
	}

	const content = unwrap(isWebMessageInfo(message) ? message.message : message)
	if (!content) {
		return undefined
	}

	const quoted = (contextInfo: proto.IContextInfo | null | undefined) => ({
		quotedId: contextInfo?.stanzaId ?? undefined,
		quotedParticipant: contextInfo?.participant ?? undefined
	})

	if (content.buttonsResponseMessage) {
		const res = content.buttonsResponseMessage
		return {
			type: 'buttons',
			id: res.selectedButtonId ?? '',
			text: res.selectedDisplayText ?? '',
			...quoted(res.contextInfo)
		}
	}

	if (content.templateButtonReplyMessage) {
		const res = content.templateButtonReplyMessage
		return {
			type: 'template',
			id: res.selectedId ?? '',
			text: res.selectedDisplayText ?? '',
			index: res.selectedIndex ?? 0,
			carouselCardIndex: res.selectedCarouselCardIndex ?? undefined,
			...quoted(res.contextInfo)
		}
	}

	if (content.listResponseMessage) {
		const res = content.listResponseMessage
		return {
			type: 'list',
			id: res.singleSelectReply?.selectedRowId ?? '',
			title: res.title ?? '',
			description: res.description ?? undefined,
			...quoted(res.contextInfo)
		}
	}

	if (content.interactiveResponseMessage) {
		const res = content.interactiveResponseMessage
		const flow = res.nativeFlowResponseMessage
		let params: unknown
		try {
			params = flow?.paramsJson ? JSON.parse(flow.paramsJson) : undefined
		} catch {
			params = undefined
		}

		const id =
			params && typeof params === 'object' && typeof (params as { id?: unknown }).id === 'string'
				? (params as { id: string }).id
				: undefined
		return {
			type: 'native_flow',
			name: flow?.name ?? '',
			version: flow?.version ?? undefined,
			paramsJson: flow?.paramsJson ?? undefined,
			params,
			id,
			text: res.body?.text ?? '',
			...quoted(res.contextInfo)
		}
	}

	return undefined
}
