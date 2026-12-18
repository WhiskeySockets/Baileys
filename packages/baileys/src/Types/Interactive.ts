import type { proto } from 'protococktail'
import type { WALocationMessage, WAMediaUpload, WASendableProduct } from './Message'

/**
 * Header of an interactive message or carousel card.
 * Set at most one of `image`, `video`, `document` or `location`.
 */
export type InteractiveHeader = {
	title?: string
	subtitle?: string
	/** JPEG thumbnail shown when the header has no media */
	jpegThumbnail?: Uint8Array
	image?: WAMediaUpload
	video?: WAMediaUpload
	document?: WAMediaUpload
	/** MIME type of `document` */
	mimetype?: string
	/** File name of `document` */
	fileName?: string
	/** WA Web ignores location headers; the phone apps show them */
	location?: WALocationMessage
	/** Product header; set `businessOwnerJid` with it */
	product?: WASendableProduct
	businessOwnerJid?: string
}

/** One row of a `single_select` native flow button */
export type NativeFlowListRow = {
	id: string
	title: string
	description?: string
	header?: string
}

export type NativeFlowListSection = {
	title?: string
	highlightLabel?: string
	rows: NativeFlowListRow[]
}

/**
 * A native flow button.
 *
 * The typed variants build `buttonParamsJson` for you. Use `{ name, buttonParamsJson }` (or
 * `{ name, params }`) for any other flow, for example `review_and_pay` or `galaxy_message`.
 *
 * WhatsApp shows either quick replies only (up to 10) or call-to-action buttons only (up to 3).
 * Mixing the two in one message makes it unrenderable.
 */
export type NativeFlowButton =
	| { type: 'quick_reply'; id: string; text: string; icon?: string }
	| { type: 'cta_url'; text: string; url: string; merchantUrl?: string; icon?: string; webviewInteraction?: boolean }
	| { type: 'cta_call'; text: string; phoneNumber: string; icon?: string }
	| { type: 'cta_copy'; text: string; code: string; icon?: string }
	/** Shown only by the phone apps; WA Web asks the user to open the phone */
	| { type: 'single_select'; title: string; sections: NativeFlowListSection[]; icon?: string }
	/** Shown only by the phone apps; WA Web asks the user to open the phone */
	| { type: 'send_location'; text?: string; icon?: string }
	| { name: string; buttonParamsJson?: string; params?: Record<string, unknown> }

/** A limited time offer shown above native flow buttons */
export type NativeFlowOffer = {
	text: string
	code?: string
	/** Omitted from the message when not set; never filled in for you */
	url?: string
	expiration?: number
}

/** A bottom sheet option list shown with native flow buttons */
export type NativeFlowBottomSheet = {
	buttonTitle: string
	listTitle?: string
}

export type NativeFlowOptions = {
	buttons: NativeFlowButton[]
	offer?: NativeFlowOffer
	bottomSheet?: NativeFlowBottomSheet
	messageParamsJson?: string
	/** WhatsApp renders only version 1. Defaults to 1. */
	messageVersion?: number
}

/** A card of a carousel. The header must carry an image or a video. */
export type InteractiveCarouselCard = {
	header: InteractiveHeader
	body?: string
	footer?: string
	/** Audio footer; replaces the text footer */
	footerAudio?: WAMediaUpload
	offer?: NativeFlowOffer
	bottomSheet?: NativeFlowBottomSheet
	buttons: NativeFlowButton[]
}

export type InteractiveCarouselOptions = {
	cards: InteractiveCarouselCard[]
	cardType?: proto.Message.InteractiveMessage.CarouselMessage.CarouselCardType
	/** WhatsApp renders only version 1. Defaults to 1. */
	messageVersion?: number
}

/**
 * An `interactiveMessage`. Set exactly one of `nativeFlow` or `carousel`.
 *
 * @example
 * ```ts
 * await sock.sendMessage(jid, {
 * 	interactive: {
 * 		body: 'Pick a size',
 * 		footer: 'Shop',
 * 		nativeFlow: {
 * 			buttons: [
 * 				{ type: 'quick_reply', id: 'size_s', text: 'Small' },
 * 				{ type: 'quick_reply', id: 'size_l', text: 'Large' }
 * 			]
 * 		}
 * 	}
 * })
 * ```
 */
export type InteractiveMessageOptions = {
	body?: string
	footer?: string
	/** Audio footer; replaces the text footer */
	footerAudio?: WAMediaUpload
	header?: InteractiveHeader
	nativeFlow?: NativeFlowOptions
	carousel?: InteractiveCarouselOptions
	/** A product collection message; set instead of nativeFlow or carousel */
	collection?: { bizJid: string; id: string }
	/** A shop storefront message; set instead of nativeFlow or carousel */
	shop?: { surface: proto.Message.InteractiveMessage.ShopMessage.Surface; id: string }
}

/**
 * Header of `replyButtons` or a `templateMessage`: a title or one media item.
 * `subtitle` and `jpegThumbnail` are not used.
 */
export type ButtonsHeader = Omit<InteractiveHeader, 'subtitle' | 'jpegThumbnail'>

export type ReplyButtonsOptions = {
	/** Main text, or the caption of the header media */
	body: string
	footer?: string
	header?: ButtonsHeader
	buttons: ReplyButton[]
}

export type TemplateOptions = {
	/** Main text, or the caption of the header media */
	body: string
	footer?: string
	header?: ButtonsHeader
	buttons: TemplateButton[]
	templateId?: string
}

export type ListOptions = {
	/** Main text */
	body: string
	/** Label of the button that opens the list */
	buttonText: string
	sections: ListSection[]
	title?: string
	footer?: string
}

/**
 * A reply button of `replyButtons`, sent as a native flow button: a quick reply, a
 * single-select list, or the named native flow. The proto shape is accepted too.
 */
export type ReplyButton =
	| { id: string; text: string }
	| { type: 'single_select'; text: string; sections: NativeFlowListSection[] }
	| { name: string; paramsJson: string; text?: string }
	| proto.Message.ButtonsMessage.IButton

/** A button of a `templateMessage`. The proto shape is accepted too. */
export type TemplateButton =
	| { type: 'quick_reply'; id: string; text: string }
	| { type: 'url'; text: string; url: string }
	| { type: 'call'; text: string; phoneNumber: string }
	| proto.IHydratedTemplateButton

/** A row of a `listMessage`. The proto shape (`rowId`) is accepted too. */
export type ListRow = { id: string; title: string; description?: string } | proto.Message.ListMessage.IRow

export type ListSection = {
	title?: string
	rows: ListRow[]
}

/** Payload of an `interactiveResponseMessage` you send in reply to a native flow */
export type NativeFlowResponseOptions = {
	/** Native flow name, for example `galaxy_message` */
	name: string
	/** Serialised with `JSON.stringify` when `paramsJson` is not set */
	params?: Record<string, unknown>
	paramsJson?: string
	/** Defaults to 1 */
	version?: number
	/** Text shown in the reply bubble */
	body?: string
}

type InteractiveResponseBase = {
	/** ID of the message that was answered (`contextInfo.stanzaId`) */
	quotedId?: string
	/** Author of the answered message in groups (`contextInfo.participant`) */
	quotedParticipant?: string
}

/** A reply to buttons, a list, a template or a native flow, normalised by `getInteractiveResponse` */
export type InteractiveResponse = InteractiveResponseBase &
	(
		| {
				/** Reply to a `buttonsMessage` sent by another client */
				type: 'buttons'
				id: string
				text: string
		  }
		| {
				/** Reply to a quick reply of a `templateMessage`, `interactiveMessage` or carousel card */
				type: 'template'
				id: string
				text: string
				index: number
				carouselCardIndex?: number
		  }
		| {
				/** Reply to a `listMessage` */
				type: 'list'
				id: string
				title: string
				description?: string
		  }
		| {
				/** `interactiveResponseMessage` */
				type: 'native_flow'
				name: string
				version?: number
				paramsJson?: string
				/** `paramsJson` parsed, or `undefined` when it is missing or not valid JSON */
				params?: unknown
				/** `params.id` when it is a string, as sent for `single_select` rows */
				id?: string
				text: string
		  }
	)
