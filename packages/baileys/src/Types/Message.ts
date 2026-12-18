import { proto } from 'protococktail'
import type { Readable } from 'stream'
import type { URL } from 'url'
import type { MediaType } from '../Defaults'
import type { BinaryNode } from '../WABinary'
import type { GroupMetadata } from './GroupMetadata'
import type {
	InteractiveMessageOptions,
	ListOptions,
	NativeFlowResponseOptions,
	ReplyButtonsOptions,
	TemplateOptions
} from './Interactive'
import type { WAMessageAssociationType } from './MessageAssociation'
import type { RichResponseOptions } from './RichType'
import type { CacheStore } from './Socket'

// export the WAMessage Prototypes
export { proto as WAProto }
export type { WAMessageAssociationType } from './MessageAssociation'
export const ButtonHeaderType = proto.Message.ButtonsMessage.HeaderType
export const ButtonType = proto.Message.ButtonsMessage.Button.Type
export const ProtocolType = proto.Message.ProtocolMessage.Type
/**
 * `Message.PollAddOptionMessage` (Message field 121 in WhatsApp Web): an option added to a
 * poll after it was created. protococktail does not ship it yet, so Baileys codes it by hand
 * where it reads one (group history bundles).
 */
export type PollAddOptionMessage = {
	pollCreationMessageKey?: proto.IMessageKey
	addOption?: { optionName?: string; optionHash?: string; optionDatetime?: number }
	metadata?: { pollNameHash?: Uint8Array; lastEditStanzaId?: string }
}

export type WAMessage = proto.IWebMessageInfo & {
	key: WAMessageKey
	/** A publication audience, never inferred from a quoted status or mention. */
	statusKind?: 'personal' | 'group' | 'channel'
	messageStubParameters?: any
	category?: string
	retryCount?: number
	/**
	 * Set when the message is a group status post, or an addon (reaction, revoke) the server
	 * flagged as belonging to a group status. `key.remoteJid` is the group and `key.participant`
	 * the author. Not part of the protobuf, so stores that serialise `WebMessageInfo` drop it;
	 * `isGroupStatusMessage` also checks the `groupStatusMessageV2` wrapper.
	 */
	isGroupStatus?: boolean
	/** the added poll option of a poll add-option message imported from a group history bundle */
	pollAddOption?: PollAddOptionMessage
}
export type WAMessageContent = proto.IMessage
export type WAContactMessage = proto.Message.IContactMessage
export type WAContactsArrayMessage = proto.Message.IContactsArrayMessage
export type WAMessageKey = proto.IMessageKey & {
	remoteJidAlt?: string
	remoteJidUsername?: string
	participantAlt?: string
	participantUsername?: string
	server_id?: string
	addressingMode?: string
	isViewOnce?: boolean // TODO: remove out of the message key, place in WebMessageInfo
}
export type WATextMessage = proto.Message.IExtendedTextMessage
export type WAContextInfo = proto.IContextInfo
export type WALocationMessage = proto.Message.ILocationMessage
export type WAGenericMediaMessage =
	| proto.Message.IVideoMessage
	| proto.Message.IImageMessage
	| proto.Message.IAudioMessage
	| proto.Message.IDocumentMessage
	| proto.Message.IStickerMessage
export const WAMessageStubType = proto.WebMessageInfo.StubType
export const WAMessageStatus = proto.WebMessageInfo.Status
import type { ILogger } from '../Utils/logger'
export type WAMediaPayloadURL = { url: URL | string }
export type WAMediaPayloadStream = { stream: Readable }
export type WAMediaUpload = Buffer | WAMediaPayloadStream | WAMediaPayloadURL
/** Set of message types that are supported by the library */
export type MessageType = keyof proto.Message

export enum WAMessageAddressingMode {
	PN = 'pn',
	LID = 'lid'
}

export type MessageWithContextInfo =
	| 'imageMessage'
	| 'contactMessage'
	| 'locationMessage'
	| 'extendedTextMessage'
	| 'documentMessage'
	| 'audioMessage'
	| 'videoMessage'
	| 'call'
	| 'contactsArrayMessage'
	| 'liveLocationMessage'
	| 'templateMessage'
	| 'stickerMessage'
	| 'groupInviteMessage'
	| 'templateButtonReplyMessage'
	| 'productMessage'
	| 'listMessage'
	| 'orderMessage'
	| 'listResponseMessage'
	| 'buttonsMessage'
	| 'buttonsResponseMessage'
	| 'interactiveMessage'
	| 'interactiveResponseMessage'
	| 'pollCreationMessage'
	| 'requestPhoneNumberMessage'
	| 'messageHistoryBundle'
	| 'eventMessage'
	| 'newsletterAdminInviteMessage'
	| 'albumMessage'
	| 'stickerPackMessage'
	| 'pollResultSnapshotMessage'
	| 'messageHistoryNotice'

export type DownloadableMessage = { mediaKey?: Uint8Array | null; directPath?: string | null; url?: string | null }

export type MessageReceiptType =
	| 'read'
	| 'read-self'
	| 'hist_sync'
	| 'peer_msg'
	| 'sender'
	| 'inactive'
	| 'played'
	| undefined

export type MediaConnInfo = {
	auth: string
	ttl: number
	hosts: { hostname: string; maxContentLengthBytes: number }[]
	fetchDate: Date
}

export interface WAUrlInfo {
	'canonical-url': string
	'matched-text': string
	title: string
	description?: string
	jpegThumbnail?: Buffer
	highQualityThumbnail?: proto.Message.IImageMessage
	originalThumbnailUrl?: string
	/** Link preview type; defaults to 0 when not set */
	previewType?: number
	linkPreviewMetadata?: proto.Message.ILinkPreviewMetadata
	favicon?: proto.Message.IMMSThumbnailMetadata
}

/** Shorthand for `contextInfo.externalAdReply` on any message; `thumbnail` accepts a Buffer or any other Uint8Array */
export type ExternalAdReplyOptions = Omit<
	proto.ContextInfo.IExternalAdReplyInfo,
	'mediaUrl' | 'sourceUrl' | 'thumbnailUrl' | 'renderLargerThumbnail'
> & {
	/** Used for mediaUrl, sourceUrl and thumbnailUrl; omitted from all three when not set */
	url?: string
	largeThumbnail?: boolean
}

// types to generate WA messages
type Mentionable = {
	/** list of jids that are mentioned in the accompanying text */
	mentions?: string[]
	/** mention all */
	mentionAll?: boolean
}
type Contextable = {
	/** add contextInfo to the message */
	contextInfo?: proto.IContextInfo
}
type ViewOnce = {
	viewOnce?: boolean
	viewOnceV2?: boolean
	viewOnceV2Extension?: boolean
	/** Wrap the message in a spoiler; recipients tap to reveal it */
	spoiler?: boolean
	/** Wrap the message in an ephemeralMessage, without a disappearing timer */
	ephemeral?: boolean
}

type WithExternalAdReply = {
	externalAdReply?: ExternalAdReplyOptions
}

type Editable = {
	edit?: WAMessageKey
}
type WithDimensions = {
	width?: number
	height?: number
}

export type PollMessageOptions = {
	name: string
	selectableCount?: number
	values: string[]
	/**
	 * Poll option type. Defaults to text options.
	 * `'IMAGE'` makes an image poll: pass `optionImageHashes`, then send each option image
	 * with a `MEDIA_POLL` association to the poll.
	 */
	contentType?: 'TEXT' | 'IMAGE'
	/** Required when `contentType` is `'IMAGE'`. SHA-256 digest of each option image, in the same order as values. WhatsApp Web uses these to match the images to their options. */
	optionImageHashes?: Uint8Array[]
	/** 32 byte message secret to encrypt poll selections */
	messageSecret?: Uint8Array
	toAnnouncementGroup?: boolean
	endDate?: Date
	hideVoter?: boolean
	canAddOption?: boolean
	/** A quiz poll; only channels can host one. The correct answer must be one of `values` */
	quiz?: { correctAnswer: string }
}

export type PollResultOptions = {
	name: string
	votes: { name: string; voteCount: number }[]
	quiz?: boolean
}

export type PollUpdateOptions = {
	key: WAMessageKey
	/** The encrypted vote, ready to send; encrypting it is the caller's job */
	vote: proto.Message.IPollUpdateMessage['vote']
	metadata?: proto.Message.IPollUpdateMessage['metadata']
}

export type OrderMessageOptions = {
	text: string
	thumbnail: Buffer
	title?: string
	itemCount?: number
	totalAmount1000?: number
	currencyCode?: string
	token?: string
	sellerJid?: string
}

export type InvoiceMessageOptions = {
	note: string
	image?: WAMediaUpload
	document?: WAMediaUpload
	mimetype?: string
}

export type RequestPaymentOptions = {
	from: string
	amount1000: number
	currencyCode: string
	note: string
	expiry?: Date
}

export type AlbumMediaItem =
	| ({ image: WAMediaUpload; caption?: string } & Mentionable & Contextable)
	| ({ video: WAMediaUpload; caption?: string; gifPlayback?: boolean } & Mentionable & Contextable)

export type EventMessageOptions = {
	name: string
	description?: string
	startDate: Date
	endDate?: Date
	location?: WALocationMessage
	call?: 'audio' | 'video'
	isCancelled?: boolean
	isScheduleCall?: boolean
	extraGuestsAllowed?: boolean
	messageSecret?: Uint8Array<ArrayBufferLike>
}

export type AlbumMessageOptions = {
	/** Number of images expected in the album */
	expectedImageCount?: number
	/** Number of videos expected in the album */
	expectedVideoCount?: number
}

type SharePhoneNumber = {
	sharePhoneNumber: boolean
}

type RequestPhoneNumber = {
	requestPhoneNumber: boolean
}

type AssociableMessage = {
	/** Link this message to a previously sent message by passing that message or its key. */
	association?: { type: WAMessageAssociationType; parent: WAMessageKey | WAMessage }
}

export type AnyMediaMessageContent = (
	| ({
			image: WAMediaUpload
			caption?: string
			jpegThumbnail?: string
	  } & Mentionable &
			Contextable &
			WithDimensions)
	| ({
			video: WAMediaUpload
			caption?: string
			gifPlayback?: boolean
			jpegThumbnail?: string
			/** duration in seconds; read from the file when not set, as are width & height */
			seconds?: number
			/** if set to true, will send as a `video note` */
			ptv?: boolean
	  } & Mentionable &
			Contextable &
			WithDimensions)
	| {
			audio: WAMediaUpload
			/** if set to true, will send as a `voice note` */
			ptt?: boolean
			/** optionally tell the duration of the audio */
			seconds?: number
	  }
	| ({
			sticker: WAMediaUpload
			isAnimated?: boolean
			/** Send as a lottie sticker */
			isLottie?: boolean
			/** sound to play with the sticker: Ogg Opus or MP4/M4A, at most 1 MB and 30 seconds */
			sound?: WAMediaUpload
	  } & WithDimensions)
	| ({
			document: WAMediaUpload
			mimetype: string
			fileName?: string
			caption?: string
	  } & Contextable)
) & { mimetype?: string } & Editable &
	AssociableMessage & {
		/** @deprecated Use `association: { type: 'MEDIA_ALBUM', parent: albumParentKey }` instead. */
		albumParentKey?: WAMessageKey
	}

export type ButtonReplyInfo = {
	displayText: string
	id: string
	index: number
	/** Index of the carousel card whose button was pressed (template replies only) */
	carouselCardIndex?: number
}

/**
 * Text or media with reply buttons, sent as an `interactiveMessage` with native flow quick replies,
 * the form every client renders. Recipients reply with a `templateButtonReplyMessage`, which
 * `getInteractiveResponse` reads as `type: 'template'` with the same `id` and `text`.
 *
 * @example
 * ```ts
 * await sock.sendMessage(jid, {
 * 	replyButtons: {
 * 		body: 'Continue?',
 * 		buttons: [
 * 			{ id: 'yes', text: 'Yes' },
 * 			{ id: 'no', text: 'No' }
 * 		]
 * 	}
 * })
 * ```
 */
export type ButtonsMessageContent = {
	replyButtons: ReplyButtonsOptions
} & Mentionable &
	Contextable

/**
 * Text or media with template buttons, sent as a `templateMessage`.
 * WhatsApp shows templates only when they come from the Business API, so recipients usually
 * see nothing. Prefer `interactive` for new code.
 */
export type TemplateMessageContent = {
	template: TemplateOptions
} & Mentionable &
	Contextable

/** A single-select list, sent as a `listMessage`. Recipients reply with a `listResponseMessage`. */
export type ListMessageContent = {
	list: ListOptions
} & Mentionable &
	Contextable

/** An `interactiveMessage` with native flow buttons or a carousel */
export type InteractiveMessageContent = {
	interactive: InteractiveMessageOptions
	/** Wrap the interactive message in a templateMessage */
	interactiveAsTemplate?: boolean
	templateId?: string
} & Mentionable &
	Contextable

/** One sticker of a {@link StickerPackOptions} */
export type StickerPackSticker = {
	/** WebP image, at most 1 MB. Other image formats are converted when `sharp` is installed */
	data: WAMediaUpload
	/** emojis the sticker stands for; the pack can carry at most 180 in total */
	emojis?: string[]
	/** text for screen readers */
	accessibilityLabel?: string
	/** a Lottie animation instead of a WebP image; the data is sent unchanged */
	isLottie?: boolean
}

/**
 * A sticker pack, sent as a `stickerPackMessage` that recipients can open and save.
 *
 * @example
 * ```ts
 * await sock.sendMessage(jid, {
 * 	stickerPack: {
 * 		name: 'Cats',
 * 		publisher: 'Me',
 * 		cover: { url: './cover.png' },
 * 		stickers: [{ data: { url: './cat-1.webp' }, emojis: ['😺'] }]
 * 	}
 * })
 * ```
 */
export type StickerPackOptions = {
	name: string
	publisher: string
	/** tray icon of the pack; needs `sharp` or `jimp` unless it is already a PNG */
	cover: WAMediaUpload
	/** 1 to 60 stickers */
	stickers: StickerPackSticker[]
	description?: string
	/** letters, digits, `.`, `_` and `-`; a random ID is used when not set */
	packId?: string
}

export type GroupInviteInfo = {
	inviteCode: string
	inviteExpiration: number
	text: string
	jid: string
	subject: string
}

export type WASendableProduct = Omit<proto.Message.ProductMessage.IProductSnapshot, 'productImage'> & {
	productImage: WAMediaUpload
}

export type AnyRegularMessageContent = (
	| ({
			text: string
			linkPreview?: WAUrlInfo | null
			/** Favicon image uploaded for the link preview */
			favicon?: WAMediaUpload
	  } & Mentionable &
			Contextable &
			Editable)
	| AnyMediaMessageContent
	| { event: EventMessageOptions }
	| ({
			poll: PollMessageOptions
	  } & Mentionable &
			Contextable &
			Editable)
	| ({
			album: AlbumMessageOptions
	  } & Contextable &
			Mentionable)
	| {
			contacts: {
				displayName?: string
				contacts: proto.Message.IContactMessage[]
			}
	  }
	| {
			location: WALocationMessage
	  }
	| { react: proto.Message.IReactionMessage }
	| {
			buttonReply: ButtonReplyInfo
			type: 'template' | 'plain'
	  }
	| {
			groupInvite: GroupInviteInfo
	  }
	| ButtonsMessageContent
	| TemplateMessageContent
	| ListMessageContent
	| InteractiveMessageContent
	| ({
			/** Answer a native flow with an `interactiveResponseMessage` */
			nativeFlowResponse: NativeFlowResponseOptions
	  } & Contextable)
	| {
			listReply: Omit<proto.Message.IListResponseMessage, 'contextInfo'>
	  }
	| {
			pin: WAMessageKey
			type: proto.PinInChat.Type
			/**
			 * 24 hours, 7 days, 30 days
			 */
			time?: 86400 | 604800 | 2592000
	  }
	| {
			product: WASendableProduct
			businessOwnerJid?: string
			body?: string
			footer?: string
	  }
	| SharePhoneNumber
	| RequestPhoneNumber
	| ({
			keep: WAMessageKey
			type: proto.KeepType
	  } & Contextable)
	| ({
			pollResult: PollResultOptions
	  } & Mentionable &
			Contextable)
	| {
			pollUpdate: PollUpdateOptions
	  }
	| {
			paymentInvite: {
				serviceType: proto.Message.PaymentInviteMessage.ServiceType
				expiry?: Date
			}
	  }
	| ({
			order: OrderMessageOptions
	  } & Contextable)
	| ({
			invoice: InvoiceMessageOptions
	  } & Contextable)
	| ({
			requestPayment: RequestPaymentOptions
	  } & Contextable)
	| ({
			stickerPack: StickerPackOptions
	  } & Contextable)
	| ({
			richResponse: RichResponseOptions
	  } & Mentionable &
			Contextable)
) &
	ViewOnce &
	WithExternalAdReply &
	AssociableMessage

export type AnyMessageContent =
	| AnyRegularMessageContent
	| {
			/** Send an album parent plus its media children in one call */
			albumMedia: AlbumMediaItem[]
			/** Delay between album children in milliseconds; defaults to 0 */
			albumDelayMs?: number
	  }
	| ({
			forward: WAMessage
			force?: boolean
	  } & AssociableMessage)
	| {
			/** Delete your message or anyone's message in a group (admin required) */
			delete: WAMessageKey
	  }
	| {
			disappearingMessagesInChat: boolean | number
	  }
	| {
			limitSharing: boolean
	  }

export type GroupMetadataParticipants = Pick<GroupMetadata, 'participants'>

type MinimalRelayOptions = {
	/** override the message ID with a custom provided string */
	messageId?: string
	/** should we use group metadata cache, or fetch afresh from the server; default assumed to be "true" */
	useCachedGroupMetadata?: boolean
	/** Mark a newsletter post as subscriber-only. Omit for ordinary posts. */
	newsletterSubscriberOnly?: boolean
}

export type MessageRelayOptions = MinimalRelayOptions & {
	/** only send to a specific participant; used when a message decryption fails for a single user */
	participant?: { jid: string; count: number }
	/** additional attributes to add to the WA binary node */
	additionalAttributes?: { [_: string]: string }
	additionalNodes?: BinaryNode[]
	/** should we use the devices cache, or fetch afresh from the server; default assumed to be "true" */
	useUserDevicesCache?: boolean
	/** jid list of participants for status@broadcast */
	statusJidList?: string[]
	/** mark the stanza as a group status (`<meta is_group_status="true">`); the jid must be a group */
	groupStatus?: boolean
}

/** options for `sock.sendGroupHistory` */
export type SendGroupHistoryOptions = {
	/**
	 * send the MessageHistoryNotice to the whole group after the bundle is acknowledged,
	 * so other members know these receivers already got the history (default true, as WA Web)
	 */
	sendNotice?: boolean
	/** maximum number of messages in the bundle (default and WA Web limit: 100; larger values are capped) */
	limit?: number
	/** only share messages newer than this many seconds (default and WA Web limit: 30 days; larger values are capped) */
	timeLimitSeconds?: number
	/** timeout for the bundle upload */
	mediaUploadTimeoutMs?: number
	/**
	 * messages currently pinned in the group, most recently pinned first. A pin older than the
	 * time window goes in as an out-of-window pin, as WA Web does (text-like messages only).
	 */
	pinnedMessages?: WAMessage[]
	/**
	 * comments on the shared messages, sent in the bundle's `commentMessages` (WA Web does not fill this yet).
	 * Comments whose `commentMetadata.commentParentKey` is not a bundled message are left out.
	 */
	commentMessages?: WAMessage[]
	/** the chat theme message, sent as the bundle's `themeMessage` (WA Web does not fill this yet) */
	themeMessage?: WAMessage
	/**
	 * options added to shared polls: messages with `pollAddOption` and a
	 * `messageContextInfo.messageAssociation.parentMessageKey` pointing at the poll.
	 * They go into the bundle's poll add-option lists.
	 */
	pollAddOptionMessages?: WAMessage[]
}

/** result of `sock.sendGroupHistory` */
export type SendGroupHistoryResult = {
	/** the MessageHistoryBundle message, sent only to the receivers and my other devices */
	bundle: WAMessage
	/** the MessageHistoryNotice message sent to the group, unless `sendNotice` was false or it failed */
	notice?: WAMessage
	/**
	 * set when the server accepted the bundle but relaying the notice failed. Only errors seen
	 * while relaying are reported; the notice's own server ack is not awaited
	 */
	noticeError?: Error
	/**
	 * keys of the in-window messages that went into the bundle, newest first. Out-of-window pins,
	 * comments, the theme and poll add-option messages are not listed.
	 */
	sharedMessageKeys: WAMessageKey[]
}

export type MiscMessageGenerationOptions = MinimalRelayOptions & {
	/** optional, if you want to manually set the timestamp of the message */
	timestamp?: Date
	/** the message you want to quote */
	quoted?: WAMessage
	/** disappearing messages settings */
	ephemeralExpiration?: number | string
	/**
	 * timeout for media upload to WA server.
	 * On Node.js it is how long an upload may go without network activity before the next host is tried
	 * (default 60 seconds, 0 turns it off). On other runtimes it is the total time allowed (no default).
	 */
	mediaUploadTimeoutMs?: number
	/** jid list of participants for status@broadcast */
	statusJidList?: string[]
	/** backgroundcolor for status */
	backgroundColor?: string
	/** font type for status */
	font?: number
	/** if it is broadcast */
	broadcast?: boolean
	/**
	 * Send to a group as a group status. Posts are wrapped in `groupStatusMessageV2`; reactions and
	 * deletes that target a group status are sent unwrapped with the group status meta flag.
	 */
	groupStatus?: boolean
	/**
	 * Users or groups to mention in a status sent to `status@broadcast` (at most 5). Each target
	 * also gets a mention notice. Include the people who should see the status in `statusJidList`.
	 */
	statusMentions?: string[]
	/**
	 * Schedule the message to be posted at this time (a `Date` or unix seconds) instead of now.
	 * Only text, or one image or video that is not view once, can be scheduled, in individual chats and groups.
	 * The message is sent now, encrypted, and WhatsApp posts it at that time
	 */
	scheduledTimestamp?: Date | number
}
export type MessageGenerationOptionsFromContent = MiscMessageGenerationOptions & {
	userJid: string
}

export type WAMediaUploadFunction = (
	encFilePath: string,
	opts: { fileEncSha256B64: string; mediaType: MediaType; timeoutMs?: number; newsletter?: boolean }
) => Promise<{
	mediaUrl: string
	directPath: string
	meta_hmac?: string
	ts?: number
	fbid?: number
	handle?: string
	/** server-generated thumbnail of a channel image or video, from the upload response's thumbnail_info */
	thumbnailDirectPath?: string
	/** base64 SHA-256 of the server-generated thumbnail */
	thumbnailSha256?: string
}>

export type MediaGenerationOptions = {
	logger?: ILogger
	mediaTypeOverride?: MediaType
	upload: WAMediaUploadFunction
	/** cache media so it does not have to be uploaded again */
	mediaCache?: CacheStore

	mediaUploadTimeoutMs?: number

	options?: RequestInit

	backgroundColor?: string

	font?: number
}
export type MessageContentGenerationOptions = MediaGenerationOptions & {
	getUrlInfo?: (text: string) => Promise<WAUrlInfo | undefined>
	getProfilePicUrl?: (jid: string, type: 'image' | 'preview') => Promise<string | undefined>
	getCallLink?: (type: 'audio' | 'video', event?: { startTime: number }) => Promise<string | undefined>
	jid?: string
}
export type MessageGenerationOptions = MessageContentGenerationOptions & MessageGenerationOptionsFromContent

/**
 * Type of message upsert
 * 1. notify => notify the user, this message was just received
 * 2. append => append the message to the chat history, no notification required
 */
export type MessageUpsertType = 'append' | 'notify'

export type MessageUserReceipt = proto.IUserReceipt

export type WAMessageUpdate = { update: Partial<WAMessage>; key: WAMessageKey }

export type WAMessageCursor = { before: WAMessageKey | undefined } | { after: WAMessageKey | undefined }

export type MessageUserReceiptUpdate = { key: WAMessageKey; receipt: MessageUserReceipt }

export type MediaDecryptionKeyInfo = {
	iv: Uint8Array
	cipherKey: Uint8Array
	macKey?: Uint8Array
}

export type MinimalMessage = Pick<WAMessage, 'key' | 'messageTimestamp'>
