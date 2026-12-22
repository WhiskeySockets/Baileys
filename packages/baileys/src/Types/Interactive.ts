import type { proto } from 'protococktail'
import type { WALocationMessage, WAMediaUpload } from './Message'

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
	/** MIME type of `document`. Required with `document`: sending fails with a 400 error without it. */
	mimetype?: string
	/** File name of `document` */
	fileName?: string
	/** WA Web ignores location headers; the phone apps show them */
	location?: WALocationMessage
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
 * WhatsApp Web shows either quick replies only (up to 10) or call-to-action buttons only (up to 3).
 * Mixing the two in one message makes WhatsApp Web refuse it.
 */
export type NativeFlowButton =
	| { type: 'quick_reply'; id: string; text: string }
	| { type: 'cta_url'; text: string; url: string; merchantUrl?: string }
	| { type: 'cta_call'; text: string; phoneNumber: string }
	| { type: 'cta_copy'; text: string; code: string }
	/** Not shown on iPhone or WhatsApp Web. Prefer `list`, which every client shows. */
	| { type: 'single_select'; title: string; sections: NativeFlowListSection[] }
	/** Not shown on iPhone, Android or WhatsApp Web. Prefer `requestLocation`. */
	| { type: 'send_location'; text?: string }
	| { name: string; buttonParamsJson?: string; params?: Record<string, unknown> }

/**
 * A limited-time offer card rendered at the top of an interactive message on mobile clients
 * (Android, Business Android, iPhone and Mac). Tapping the card copies `copyCode` to the clipboard
 * when set, or opens `url` otherwise.
 */
export type LimitedTimeOfferOptions = {
	/** Bold title shown on the offer card */
	text: string
	/** Optional URL opened on tap when `copyCode` is omitted. Ignored when `copyCode` is set. Defaults to `''`. */
	url?: string
	/** Code copied to the clipboard when the user taps the card */
	copyCode?: string
	/** Optional expiration timestamp in Unix milliseconds (or a `Date`) */
	expirationTime?: number | Date
}

export type NativeFlowOptions = {
	buttons: NativeFlowButton[]
	messageParamsJson?: string
	/** Optional limited-time offer card serialized into `messageParamsJson.limited_time_offer` */
	limitedTimeOffer?: LimitedTimeOfferOptions
	/** WhatsApp renders only version 1. Defaults to 1. */
	messageVersion?: number
	/**
	 * How a message carrying a `cta_copy` button goes out.
	 *
	 * - `'auto'` (default): in 1:1 chats, primary phones (`device === 0`) receive a `limited_time_offer`
	 *   copy card for text-only `cta_copy` (renders and copies natively on consumer Android, Business Android
	 *   and iPhone with no media header) or a `documentWithCaptionMessage`-wrapped `interactiveMessage` when
	 *   header media is present, while linked devices (`device > 0`, e.g. WhatsApp Web) receive the unwrapped
	 *   `interactiveMessage` with `cta_copy` so one-click copying works on Web too. Groups send one unwrapped
	 *   `interactiveMessage`.
	 * - `'offer'`: sends a text-only `cta_copy` as a `limited_time_offer` copy card to every device (renders
	 *   and copies on consumer Android, Business Android, iPhone and Mac; WhatsApp Web does not render offer
	 *   cards).
	 * - `'wrapped'`: wraps the `interactiveMessage` in `documentWithCaptionMessage` for every device (renders
	 *   and copies on iPhone, Mac, Business Android, and consumer Android when header media is present; WhatsApp
	 *   Web cannot load wrapped native flow messages).
	 * - `'interactive'`: sends the unwrapped `interactiveMessage` untouched to every device.
	 */
	copyButtonFormat?: 'auto' | 'offer' | 'wrapped' | 'interactive'
}

/** A card of a carousel. The header must carry an image or a video. */
export type InteractiveCarouselCard = {
	header: InteractiveHeader
	body?: string
	footer?: string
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
	header?: InteractiveHeader
	nativeFlow?: NativeFlowOptions
	carousel?: InteractiveCarouselOptions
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

/** A reply button of `replyButtons`, sent as a native flow quick reply. The proto shape is accepted too. */
export type ReplyButton = { id: string; text: string } | proto.Message.ButtonsMessage.IButton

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
