import type { proto } from 'protococktail'
import type { WALocationMessage, WAMediaUpload } from './Message'
import type { PaymentButton } from './Payment'

/**
 * Header of an interactive message or carousel card.
 * Set at most one of `image`, `video`, `document` or `location`.
 */
export type InteractiveHeader = {
	/** The title, in bold above the text. */
	title?: string
	/** A second line under the title. */
	subtitle?: string
	/** JPEG thumbnail shown when the header has no media. */
	jpegThumbnail?: Uint8Array
	/** An image. */
	image?: WAMediaUpload
	/** A video. */
	video?: WAMediaUpload
	/** Play the header `video` as a GIF, uploading it through the GIF media path. */
	gifPlayback?: boolean
	/** A file. Set `mimetype` too. */
	document?: WAMediaUpload
	/** MIME type of `document`. Required with `document`: sending fails with a 400 error without it. */
	mimetype?: string
	/** File name of `document`. */
	fileName?: string
	/** WA Web ignores location headers; the phone apps show them. */
	location?: WALocationMessage
}

/** One row of a `single_select` native flow button. */
export type NativeFlowListRow = {
	/** The ID you get back when someone picks the row. */
	id: string
	/** The text of the row. */
	title: string
	/** A smaller line under the title. */
	description?: string
	/** A heading above the title. */
	header?: string
}

/** A group of rows in a `single_select` button. */
export type NativeFlowListSection = {
	/** The heading of the group. */
	title?: string
	/** A badge next to the heading. */
	highlightLabel?: string
	/** The rows. */
	rows: NativeFlowListRow[]
}

/**
 * A native flow button.
 *
 * The typed variants build `buttonParamsJson` for you. Use `{ name, buttonParamsJson }` (or
 * `{ name, params }`) for any other flow, for example `booking_confirmation`.
 *
 * WhatsApp Web shows either quick replies only (up to 10) or call-to-action buttons only (up to 3).
 * Mixing the two in one message makes WhatsApp Web refuse it.
 */
export type NativeFlowButton =
	| PaymentButton
	| {
			type: 'quick_reply'
			/** The ID you get back when someone taps the button. */
			id: string
			/** The text on the button. */
			text: string
	  }
	| {
			type: 'cta_url'
			/** The text on the button. */
			text: string
			/** The link to open. */
			url: string
			/** The link of the business, if it is different. */
			merchantUrl?: string
			/** Asks WhatsApp to open the page inside the app instead of the browser. */
			webview?: boolean
	  }
	| {
			type: 'cta_call'
			/** The text on the button. */
			text: string
			/** The number to call. */
			phoneNumber: string
	  }
	| {
			type: 'cta_copy'
			/** The text on the button. */
			text: string
			/** The text to copy. */
			code: string
	  }
	| {
			type: 'cta_catalog'
			/** The business phone number with country code (digits only, optional leading `+`). Must not be a LID. */
			businessPhoneNumber: string
			/** Product ID to open directly (`catalog_product_id`). Omit to open the full catalog. */
			productId?: string
			/** Optional label on the button (`display_text`). When omitted, WhatsApp uses its localized catalog label. */
			text?: string
	  }
	| {
			type: 'catalog_message'
			/** The business phone number with country code (digits only, optional leading `+`). Must not be a LID. */
			businessPhoneNumber: string
			/** Optional product retailer ID used as the catalog thumbnail (`thumbnail_product_retailer_id`). */
			thumbnailProductRetailerId?: string
	  }
	| {
			type: 'galaxy_message'
			/** The text on the button that opens the Flow (`flow_cta`). */
			text: string
			/** The Flow ID (`flow_id`, decimal digits). */
			flowId: string
			/** Token tying the Flow reply back to this message (`flow_token`). Defaults to a random UUID. */
			flowToken?: string
			/** Flow message version (`flow_message_version`). WA Web requires `'3'` or higher. Defaults to `'3'`. */
			flowMessageVersion?: string
			/** Action run when the Flow opens (`flow_action`). Defaults to `'navigate'`. */
			flowAction?: 'navigate' | 'data_exchange'
			/** Initial screen and payload passed to the Flow (`flow_action_payload`). */
			flowActionPayload?: Record<string, unknown>
			/** Flow state (`mode`): `'draft'` for unpublished Flows, `'published'` otherwise. */
			mode?: 'draft' | 'published'
			/** Optional Flow name (`flow_name`). */
			flowName?: string
			/** Optional inline Flow JSON (`flow_json`). */
			flowJson?: Record<string, unknown> | string
			/** Optional form type (`form_type`, for example `'template'` on Business app forms). */
			formType?: string
	  }
	/** Not shown on iPhone or WhatsApp Web. Prefer `list`, which every client shows. */
	| {
			type: 'single_select'
			/** The text on the button that opens the list. */
			title: string
			/** The rows to pick from, in groups. */
			sections: NativeFlowListSection[]
	  }
	/** Not shown on iPhone, Android or WhatsApp Web. Ask for the location in a text message. */
	| {
			type: 'send_location'
			/** The text on the button. */
			text?: string
	  }
	| {
			/** The name of the flow, for example `review_and_pay`. */
			name: string
			/** The flow's parameters as JSON. Used instead of `params` when both are set. */
			buttonParamsJson?: string
			/** The flow's parameters. */
			params?: Record<string, unknown>
	  }

/**
 * A limited-time offer card rendered at the top of an interactive message on mobile clients
 * (Android, Business Android, iPhone and Mac). Tapping the card copies `copyCode` to the clipboard
 * when set, or opens `url` otherwise.
 */
export type LimitedTimeOfferOptions = {
	/** Bold title shown on the offer card. */
	text: string
	/** Optional URL opened on tap when `copyCode` is omitted. Ignored when `copyCode` is set. Defaults to `''`. */
	url?: string
	/** Code copied to the clipboard when the user taps the card. */
	copyCode?: string
	/** Optional expiration timestamp in Unix milliseconds (or a `Date`). */
	expirationTime?: number | Date
}

/** The buttons of an interactive message. */
export type NativeFlowOptions = {
	/** The buttons: up to 10 quick replies, or up to 3 other buttons. */
	buttons: NativeFlowButton[]
	/** Extra parameters of the message as JSON. `limitedTimeOffer` is added to them. */
	messageParamsJson?: string
	/** Optional limited-time offer card serialized into `messageParamsJson.limited_time_offer`. */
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
	/**
	 * How the stanza names the flow of the buttons. The name always comes from the first button,
	 * so put the button that decides the kind of message first.
	 *
	 * By default, a message goes out as `'interactive'` if its first button is `payment_info` (which `pix_key`
	 * becomes), `review_and_pay`, `payment_reminder`, `payment_status` or `payment_method`, because Android drops
	 * these under the name `mixed`. Every other message goes out as `'compat'`.
	 *
	 * - `'compat'`: the name is always `mixed`.
	 * - `'merchant'`: the name is an attribute, `<biz native_flow_name="order_details">` for `review_and_pay`.
	 *   WhatsApp Web sends orders, order status, payment status and payment methods of a business this way.
	 * - `'interactive'`: the name is in a nested node. WhatsApp Web sends Pix codes, Pix keys and
	 *   payment requests this way.
	 *
	 * With `'merchant'` and `'interactive'`, Baileys does not adapt copy buttons to each device, as `copyButtonFormat`
	 * `'auto'` does. The formats `'offer'` and `'wrapped'` still apply. `sendMessage` throws if the first button has no
	 * known flow, if it is a copy button that `'offer'` turns into a card, or if the buttons can't be in one message.
	 * The server can refuse a named flow that the account may not use. A retry that takes the message from `getMessage`
	 * uses the default, because the message does not hold this choice.
	 */
	bizMode?: 'compat' | 'merchant' | 'interactive'
}

/** A card of a carousel. The header must carry an image or a video. */
export type InteractiveCarouselCard = {
	/** The card's image or video, and its title. */
	header: InteractiveHeader
	/** The card's text. */
	body?: string
	/** Small text at the bottom of the card. */
	footer?: string
	/** The card's buttons. */
	buttons: NativeFlowButton[]
}

/** Cards people can swipe through. */
export type InteractiveCarouselOptions = {
	/** The cards. */
	cards: InteractiveCarouselCard[]
	/** How the cards look. */
	cardType?: proto.Message.InteractiveMessage.CarouselMessage.CarouselCardType
	/** WhatsApp renders only version 1. Defaults to 1. */
	messageVersion?: number
}

/** One answer people can pick in a form. */
export type FormChoice = {
	/** The ID you get back when someone picks it. */
	id: string
	/** The text of the answer. */
	title: string
}

/** A question with answers to pick from. */
export type FormChoiceStep = {
	/** A question with answers to pick from. */
	type: 'choice'
	/** The name of the question in the answers you get back. */
	id: string
	/** The question. */
	label: string
	/** The answers to pick from, 1 to 100. */
	options: FormChoice[]
	/** Lets people pick more than one answer. */
	multiple?: boolean
	/** Lets people write an answer of their own. You get their text back instead of an option ID. */
	allowCustomAnswer?: boolean
	/** The option IDs that are picked at the start. */
	default?: string | string[]
	/** The text of the button that leaves this step. */
	button?: string
}

/** A follow-up question that shows up when someone picks a pill. */
export type FormFollowUp = Omit<FormChoiceStep, 'type' | 'label' | 'button'> & {
	/** The question. */
	label?: string
}

/** An answer shown as a pill. */
export type FormPill = FormChoice & {
	/** Up to 3 questions that show up below once someone picks this pill. Not possible with `multiple`. */
	followUps?: FormFollowUp[]
}

/** A question with its answers in a row of pills, which can open follow-up questions. */
export type FormPillStep = Omit<FormChoiceStep, 'type' | 'options'> & {
	/** A question with its answers in a row of pills. */
	type: 'pills'
	/** The pills, 1 to 14. */
	options: FormPill[]
}

/** A text field of a form. */
export type FormTextField = {
	/** The name of the field in the answers you get back. */
	id: string
	/** The text that says what to write. */
	label: string
	/** People can't go on without filling it in. */
	required?: boolean
	/** The text it holds at the start, up to 128 characters. */
	default?: string
}

/** A step with text fields to fill in. */
export type FormTextStep = {
	/** A step with text fields. */
	type: 'text'
	/** The heading above the fields. */
	label: string
	/** The fields, 1 to 5. */
	fields: FormTextField[]
	/** The text of the button that leaves this step. */
	button?: string
}

/** A form that opens in the chat. The whole form is in the message, so it needs no setup at Meta. */
export type FormOptions = {
	/** The text on the button that opens the form. */
	button: string
	/** The steps, 1 to 3. People see one at a time. */
	steps: (FormChoiceStep | FormPillStep | FormTextStep)[]
}

/**
 * The answers of a form, by the ID of the question or field. Something left empty is missing.
 * A question with `multiple` gives a list, but some clients send a single text if someone only wrote
 * an answer of their own. `[answers.topics ?? []].flat()` reads both.
 */
export type FormAnswers = Record<string, string | string[]>

/**
 * An `interactiveMessage`. Set exactly one of `nativeFlow`, `form` or `carousel`.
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
	/** The main text. */
	body?: string
	/** Small text under the main text. */
	footer?: string
	/** A title, or an image, video, file or location above the text. */
	header?: InteractiveHeader
	/** Buttons under the message. */
	nativeFlow?: NativeFlowOptions
	/** A form people fill in in the chat. */
	form?: FormOptions
	/** Cards people can swipe through. */
	carousel?: InteractiveCarouselOptions
}

/**
 * Header of `replyButtons` or a `templateMessage`: a title or one media item.
 * `subtitle` and `jpegThumbnail` are not used.
 */
export type ButtonsHeader = Omit<InteractiveHeader, 'subtitle' | 'jpegThumbnail'>

/** A message with reply buttons. */
export type ReplyButtonsOptions = {
	/** Main text, or the caption of the header media. */
	body: string
	/** Small text under the main text. */
	footer?: string
	/** A title, or an image, video, file or location above the text. */
	header?: ButtonsHeader
	/** The buttons. */
	buttons: ReplyButton[]
}

/** A message built like a WhatsApp Business template. */
export type TemplateOptions = {
	/** Main text, or the caption of the header media. */
	body: string
	/** Small text under the main text. */
	footer?: string
	/** A title, or an image, video, file or location above the text. Template headers cannot play as a GIF. */
	header?: Omit<ButtonsHeader, 'gifPlayback'>
	/** The buttons. */
	buttons: TemplateButton[]
	/** The template's ID. */
	templateId?: string
}

/** A message with a button that opens a list. */
export type ListOptions = {
	/** Main text. */
	body: string
	/** Label of the button that opens the list. */
	buttonText: string
	/** The rows to pick from, in groups. */
	sections: ListSection[]
	/** A title above the main text. */
	title?: string
	/** Small text under the main text. */
	footer?: string
}

/** A reply button of `replyButtons`, sent as a native flow quick reply. The proto shape is accepted too. */
export type ReplyButton =
	| {
			/** The ID you get back when someone taps the button. */
			id: string
			/** The text on the button. */
			text: string
	  }
	| proto.Message.ButtonsMessage.IButton

/** A button of a `templateMessage`. The proto shape is accepted too. */
export type TemplateButton =
	| {
			type: 'quick_reply'
			/** The ID you get back when someone taps the button. */
			id: string
			/** The text on the button. */
			text: string
	  }
	| {
			type: 'url'
			/** The text on the button. */
			text: string
			/** The link to open. */
			url: string
	  }
	| {
			type: 'call'
			/** The text on the button. */
			text: string
			/** The number to call. */
			phoneNumber: string
	  }
	| proto.IHydratedTemplateButton

/** A row of a `listMessage`. The proto shape (`rowId`) is accepted too. */
export type ListRow =
	| {
			/** The ID you get back when someone picks the row. */
			id: string
			/** The text of the row. */
			title: string
			/** A smaller line under the title. */
			description?: string
	  }
	| proto.Message.ListMessage.IRow

/** A group of rows in a list. */
export type ListSection = {
	/** The heading of the group. */
	title?: string
	/** The rows. */
	rows: ListRow[]
}

/** Payload of an `interactiveResponseMessage` you send in reply to a native flow. */
export type NativeFlowResponseOptions = {
	/** Native flow name, for example `galaxy_message`. */
	name: string
	/** Serialised with `JSON.stringify` when `paramsJson` is not set. */
	params?: Record<string, unknown>
	/** The answer as JSON. Used instead of `params` when both are set. */
	paramsJson?: string
	/** Defaults to 1. */
	version?: number
	/** Text shown in the reply bubble. */
	body?: string
}

/** One named component answered in a WhatsApp Flow (`galaxy_message`) response. */
export type FlowResponseField = {
	/** ID of the screen holding this field. */
	screenId: string
	/** Component type reported by WhatsApp. */
	type: string
	/** Field name. */
	name: string
	/** Field label as text or localized object. */
	label: string | Record<string, unknown>
	/** Value submitted by the user, if any. */
	value?: unknown
	/** Whether the client marked this field as sensitive (`sensitive` or `isSensitive`). */
	isSensitive: boolean
}

/** Parsed response of a WhatsApp Flow (`galaxy_message`) carrying `wa_flow_response_params`. */
export type FlowResponse = {
	/** Flow ID (`wa_flow_response_params.flow_id`). */
	flowId: string
	/** Flow name (`wa_flow_response_params.flow_name`). */
	flowName: string
	/** Flow response bubble title (`wa_flow_response_params.title`). */
	title: string
	/** Every answered component across screens, in order. */
	fields: FlowResponseField[]
	/** Flattened answers keyed by field `name` (duplicate names keep the last value). */
	answers: Record<string, unknown>
}

type InteractiveResponseBase = {
	/** ID of the message that was answered (`contextInfo.stanzaId`). */
	quotedId?: string
	/** Author of the answered message in groups (`contextInfo.participant`). */
	quotedParticipant?: string
}

/** A reply to buttons, a list, a template or a native flow, normalised by `getInteractiveResponse`. */
export type InteractiveResponse = InteractiveResponseBase &
	(
		| {
				/** Reply to a `buttonsMessage` sent by another client */
				type: 'buttons'
				/** The ID of the button. */
				id: string
				/** The text of the button. */
				text: string
		  }
		| {
				/** Reply to a quick reply of a `templateMessage`, `interactiveMessage` or carousel card */
				type: 'template'
				/** The ID of the button. */
				id: string
				/** The text of the button. */
				text: string
				/** The button's place, starting at 0. */
				index: number
				/** The card the button is on, starting at 0. */
				carouselCardIndex?: number
		  }
		| {
				/** Reply to a `listMessage` */
				type: 'list'
				/** The ID of the row. */
				id: string
				/** The text of the row. */
				title: string
				/** The smaller line under the title. */
				description?: string
		  }
		| {
				/** `interactiveResponseMessage` */
				type: 'native_flow'
				/** The name of the flow. */
				name: string
				/** The version of the flow. */
				version?: number
				/** The answer as JSON. */
				paramsJson?: string
				/** `paramsJson` parsed, or `undefined` when it is missing or not valid JSON. */
				params?: unknown
				/** The answers, if this is the reply to a form. */
				answers?: FormAnswers
				/** Flattened Flow response, if this is a `galaxy_message` reply with `wa_flow_response_params`. */
				flowResponse?: FlowResponse
				/** `params.id` when it is a string, as sent for `single_select` rows. */
				id?: string
				/** The text of the reply. */
				text: string
		  }
	)
