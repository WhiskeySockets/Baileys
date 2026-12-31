import type Long from 'long'
import { proto } from 'protococktail'
import type { Readable } from 'stream'
import type { URL } from 'url'
import type { MediaType } from '../Defaults'
import type { BinaryNode } from '../WABinary'
import type { ChatThemeOptions } from './ChatTheme'
import type { GroupMetadata } from './GroupMetadata'
import type {
	InteractiveMessageOptions,
	ListOptions,
	NativeFlowResponseOptions,
	ReplyButtonsOptions,
	TemplateOptions
} from './Interactive'
import type { WAMessageAssociationType } from './MessageAssociation'
import type { CacheStore, HttpRequestOptions, SocketConfig } from './Socket'

// export the WAMessage Prototypes
export { proto as WAProto }
export type { WAMessageAssociationType } from './MessageAssociation'
/**
 * `Message.PollAddOptionMessage` (Message field 121 in WhatsApp Web): an option added to a
 * poll after it was created, carried on `messages.update` (`update.pollAddOption`) and on
 * group history imports.
 */
export type PollAddOptionMessage = {
	/** The poll. */
	pollCreationMessageKey?: proto.IMessageKey
	/** The new option, its hash, and when it was added. */
	addOption?: {
		/** The option's text. */
		optionName?: string
		/** The hash of the text. Votes refer to it. */
		optionHash?: string
		/** When it was added. */
		optionDatetime?: number
	}
	/** The hash of the poll's name, and the ID of its last edit. */
	metadata?: {
		/** The hash of the poll's name. */
		pollNameHash?: Uint8Array
		/** The ID of the poll's last edit. */
		lastEditStanzaId?: string
	}
}

/** A message with its key, content, time and sender. Every message event carries these. */
export type WAMessage = proto.IWebMessageInfo & {
	key: WAMessageKey
	/**
	 * Whether a status was posted for the poster's contacts, a group or a channel. Missing for ordinary messages,
	 * even ones that quote or mention a status.
	 */
	statusKind?: 'personal' | 'group' | 'channel'
	messageStubParameters?: any
	/** The category WhatsApp gave the message, for example `'peer'` for one between your own devices. */
	category?: string
	/** How many times the sender had to encrypt the message again. */
	retryCount?: number
	/**
	 * Set when the message is a group status post, or an addon (reaction, revoke) the server
	 * flagged as belonging to a group status. `key.remoteJid` is the group and `key.participant`
	 * the author. Not part of the protobuf, so stores that serialise `WebMessageInfo` drop it;
	 * `isGroupStatusMessage` also checks the `groupStatusMessageV2` wrapper.
	 */
	isGroupStatus?: boolean
	/**
	 * When the message was edited, in milliseconds. Set on the `messages.update` of an edit, next to
	 * `messageTimestamp`, which has the same time in seconds. `applyMessageEdit` uses it to put edits in order.
	 */
	editTimestampMs?: number
	/** An option added to a poll (emitted on `messages.update`, or imported from a group history bundle). */
	pollAddOption?: PollAddOptionMessage
}
/** What a message says: text, an image, a poll and so on. One field is set per kind of message. */
export type WAMessageContent = proto.IMessage
/** A shared contact. */
export type WAContactMessage = proto.Message.IContactMessage
/** Several shared contacts. */
export type WAContactsArrayMessage = proto.Message.IContactsArrayMessage
/**
 * Identifies a message: its chat, its ID and who sent it. Keep keys to reply to, react to, edit or delete messages
 * later.
 */
export type WAMessageKey = proto.IMessageKey & {
	/** The other JID of the chat: the phone number if `remoteJid` is a LID, or the LID if it is a phone number. */
	remoteJidAlt?: string
	/** The username of the person in the chat. */
	remoteJidUsername?: string
	/**
	 * The other JID of the sender in a group: the phone number if `participant` is a LID, or the LID if it is a phone
	 * number.
	 */
	participantAlt?: string
	/** The username of the sender in a group. */
	participantUsername?: string
	/** The number of a channel post. Channel methods such as `newsletterReactMessage()` need it. */
	server_id?: string
	/** Whether the chat uses phone numbers (`'pn'`) or LIDs (`'lid'`). */
	addressingMode?: string
	/**
	 * The ID of the sender's device that sent the message. Compare it with `WADeviceId`: 0 is their phone, and linked
	 * devices such as WhatsApp Web or this socket have a higher one. The JIDs of the key never include it. Missing for
	 * channels and bots, and when WhatsApp doesn't say, as for the history. Not part of the protobuf, so stores that
	 * keep only the encoded message drop it.
	 */
	device?: number
	/** Whether it is a view-once message that only the phone can open. */
	isViewOnce?: boolean // TODO: remove out of the message key, place in WebMessageInfo
}
/** Text with formatting, a link preview or a quote. */
export type WATextMessage = proto.Message.IExtendedTextMessage
/** What a message refers to: a quote, mentions, forwarding, the disappearing timer. */
export type WAContextInfo = proto.IContextInfo
/** A location. */
export type WALocationMessage = proto.Message.ILocationMessage
/** An image, video, audio, file or sticker. */
export type WAGenericMediaMessage =
	| proto.Message.IVideoMessage
	| proto.Message.IImageMessage
	| proto.Message.IAudioMessage
	| proto.Message.IDocumentMessage
	| proto.Message.IStickerMessage
/** What a system message is about, for example a group's new name or a member who left. */
export const WAMessageStubType = proto.WebMessageInfo.StubType
/** How far a message got: sent, delivered, read or played. */
export const WAMessageStatus = proto.WebMessageInfo.Status
import type { ILogger } from '../Utils/logger'
/** A file by its path or link. */
export type WAMediaPayloadURL = {
	/** A local path, or an `http(s)` or `data:` link. */
	url: URL | string
}
/** A file as a stream. It is read once. */
export type WAMediaPayloadStream = {
	/** The stream. */
	stream: Readable
}
/** A file to send: its bytes, its path or link, or a stream. */
export type WAMediaUpload = Buffer | WAMediaPayloadStream | WAMediaPayloadURL
/** A file to upload in place of the media references on a raw message. */
export type RawMediaUpload = {
	/** The file. Baileys replaces the URL, keys, hashes and size with those of this upload. */
	upload?: WAMediaUpload
}

/** An image that Baileys turns into the `jpegThumbnail` of a raw message. Needs `sharp` or `jimp`. */
export type RawThumbnailUpload = {
	/**
	 * The image, up to 16 MB. A document and a link preview also get a larger version, which is uploaded; for a link
	 * preview, that is the image itself, of any size. If it fails, the message is sent without the thumbnail.
	 */
	upload?: WAMediaUpload
}

type RawBytes =
	| Uint8Array
	| string
	| {
			/** The BufferJSON marker. */
			type: 'Buffer'
			/** The bytes as base64 or a Node.js Buffer's JSON array. */
			data: string | number[]
	  }

type RawField<T> = T extends Uint8Array
	? RawBytes
	: T extends Long | number
		? T | string
		: T extends object
			? {
					[K in keyof T]: RawField<T[K]> | (K extends 'jpegThumbnail' ? RawThumbnailUpload : never)
				} & (keyof WAGenericMediaMessage extends keyof T ? RawMediaUpload : unknown)
			: T

/** A WhatsApp message in protobuf or JSON form. Media can include an `upload` at any depth. */
export type RawMessage = RawField<proto.IMessage>

/** A kind of message, by its name in {@link WAMessageContent}. */
export type MessageType = keyof proto.Message

/** Whether a chat uses phone numbers or LIDs. */
export enum WAMessageAddressingMode {
	/** Phone numbers. */
	PN = 'pn',
	/** LIDs, which hide phone numbers. */
	LID = 'lid'
}

/** The kinds of message that can carry a quote or mentions. */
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
	| 'requestLocationMessage'
	| 'messageHistoryBundle'
	| 'eventMessage'
	| 'newsletterAdminInviteMessage'
	| 'albumMessage'
	| 'stickerPackMessage'
	| 'pollResultSnapshotMessage'
	| 'messageHistoryNotice'

/** What is needed to download a file from WhatsApp. Every media message has it. */
export type DownloadableMessage = {
	/** The key that decrypts the file. Channel files have none. */
	mediaKey?: Uint8Array | null
	/** The file's path on WhatsApp's servers. */
	directPath?: string | null
	/** The file's full link. It expires, and is only used without `directPath`. */
	url?: string | null
	/** Checked after downloading unencrypted channel media. */
	fileSha256?: Uint8Array | null
}

/** What a receipt says about a message. `undefined` means it was delivered. */
export type MessageReceiptType =
	| 'read'
	| 'read-self'
	| 'hist_sync'
	| 'peer_msg'
	| 'sender'
	| 'inactive'
	| 'played'
	| 'played-self'
	| undefined

/** Where to upload files, and permission to do so. */
export type MediaConnInfo = {
	/** The token that allows uploads. */
	auth: string
	/** How long the token works, in seconds. */
	ttl: number
	/** The servers, best first. */
	hosts: {
		/** The server's name, for example `'mmg.whatsapp.net'`. */
		hostname: string
		/** The largest file it takes, in bytes. */
		maxContentLengthBytes: number
	}[]
	/** When WhatsApp gave the token. */
	fetchDate: Date
}

/** A link preview. */
export interface WAUrlInfo {
	/** The page's own link. */
	'canonical-url': string
	/** The link as it is written in the message. */
	'matched-text': string
	/** The page's title. */
	title: string
	/** The page's description. */
	description?: string
	/** A small image, as JPEG. */
	jpegThumbnail?: Buffer
	/** A large image that was uploaded to WhatsApp. */
	highQualityThumbnail?: proto.Message.IImageMessage
	/** The link of the page's image. */
	originalThumbnailUrl?: string
}

/** A group that is mentioned in a text. */
export type GroupMention = {
	/** The JID of the group. */
	groupJid: string
	/** The name of the group. */
	groupSubject: string
}

// types to generate WA messages
type Mentionable = {
	/** The JIDs of the people mentioned in the text. The text needs `@` and the number for each. */
	mentions?: string[]
	/** Mentions everyone in the group. */
	mentionAll?: boolean
	/**
	 * The groups mentioned in the text, for example other groups of a community. The text needs `@` and the
	 * `groupJid` for each. People see the `groupSubject`, and can open the group.
	 */
	groupMentions?: GroupMention[]
}
type Contextable = {
	/** Extra fields for the message's {@link WAContextInfo}. They are merged with the ones Baileys sets. */
	contextInfo?: proto.IContextInfo
}
type ViewOnce = {
	/** Sends the image, video or voice note so it can be opened once. */
	viewOnce?: boolean
}

type Editable = {
	/** The message to replace with this one. You can edit your own messages for about 15 minutes. */
	edit?: WAMessageKey
}
type WithDimensions = {
	/** The width in pixels. Read from the file when missing, except for stickers and images with a `jpegThumbnail`. */
	width?: number
	/** The height in pixels. Read from the file when missing, except for stickers and images with a `jpegThumbnail`. */
	height?: number
}

/** A poll. */
export type PollMessageOptions = {
	/** The question. */
	name: string
	/** How many options people can pick. `0`, the default, means any number. A quiz always uses `1`. */
	selectableCount?: number
	/** The options. WhatsApp shows 2 to 12 different ones. `validatePoll` checks a poll against the limits. */
	values: string[]
	/**
	 * Turns the poll into a quiz: the option that is right, written exactly as in `values`.
	 * People can pick one option, so leave `selectableCount` out or set it to `1`.
	 * WhatsApp offers quizzes in channels.
	 */
	correctAnswer?: string
	/**
	 * Poll option type. Defaults to text options.
	 * `'IMAGE'` makes an image poll: pass `optionImageHashes`, then send each option image
	 * with a `MEDIA_POLL` association to the poll.
	 */
	contentType?: 'TEXT' | 'IMAGE'
	/** Required when `contentType` is `'IMAGE'`. SHA-256 digest of each option image, in the same order as values. WhatsApp Web uses these to match the images to their options. */
	optionImageHashes?: Uint8Array[]
	/** 32 byte message secret to encrypt poll selections. */
	messageSecret?: Uint8Array
	/** Set to `true` when the poll goes to a community's announcement group. */
	toAnnouncementGroup?: boolean
	/**
	 * Let other participants add options to the poll after it is created.
	 * Emits `pollCreationMessageV6` (unless `toAnnouncementGroup` is set).
	 */
	allowAddOption?: boolean
	/**
	 * Hide voter names from poll results.
	 * Emits `pollCreationMessageV6` (unless `toAnnouncementGroup` is set).
	 */
	hideParticipantName?: boolean
}

/** Something in a poll or event that the WhatsApp apps may not accept. */
export type ContentProblem = {
	/** The field with the problem, for example `'name'` or `'values[2]'`. */
	field: string
	/** What is wrong with it. */
	problem: string
}

/** An option to add to a poll. */
export type PollAddOptionOptions = {
	/** Key of the poll creation message the option is added to. */
	key: WAMessageKey
	/** The new option. */
	optionName: string
	/** 32 byte poll message secret; looked up from the stored poll when omitted. */
	messageSecret?: Uint8Array
}

/** Your vote in a poll. */
export type PollVoteOptions = {
	/** Key of the poll creation message. */
	key: WAMessageKey
	/**
	 * Names of the chosen options, exactly as in the poll. This replaces your earlier vote; an empty
	 * array removes it. Image poll options go by the `optionHash` bytes from the poll instead.
	 */
	selectedOptions: (string | Uint8Array)[]
	/** 32 byte poll message secret; looked up from the stored poll when omitted. */
	messageSecret?: Uint8Array
}

/** Your answer to an event invitation. */
export type EventResponseOptions = {
	/** Key of the event message. */
	key: WAMessageKey
	/** Whether you are going. */
	response: 'going' | 'notGoing' | 'maybe'
	/** People you bring along, for events with `extraGuestsAllowed`. */
	extraGuestCount?: number
	/** 32 byte event message secret; looked up from the stored event when omitted. */
	messageSecret?: Uint8Array
}

/** An event people can answer in the chat. */
export type EventMessageOptions = {
	/** The event's name, up to 100 characters. `validateEvent` checks an event against the limits of WhatsApp. */
	name: string
	/** The event's description. */
	description?: string
	/** When it starts. */
	startDate: Date
	/** When it ends. */
	endDate?: Date
	/** Where it takes place. */
	location?: WALocationMessage
	/** Adds a call link of this kind. */
	call?: 'audio' | 'video'
	/** Whether the event is off. */
	isCancelled?: boolean
	/** Whether the event is a planned call. */
	isScheduleCall?: boolean
	/** Whether guests may bring people. */
	extraGuestsAllowed?: boolean
	/** Remind guests this many seconds before the event starts. */
	reminderOffsetSec?: number
	/** The 32-byte secret that encrypts the answers. Made for you when missing. */
	messageSecret?: Uint8Array<ArrayBufferLike>
}

/** A new version of an event. It replaces all the details, so give the ones you want to keep too. */
export type EventEditOptions = EventMessageOptions & {
	/** Key of the event message to edit or cancel. */
	key: WAMessageKey
	/** Existing call join link to keep when `call` is not set. */
	joinLink?: string
}

/** An album. Send this first, then each image and video with an `association` to it. */
export type AlbumMessageOptions = {
	/** Number of images expected in the album. */
	expectedImageCount?: number
	/** Number of videos expected in the album. */
	expectedVideoCount?: number
}

type SharePhoneNumber = {
	/** Shares your phone number with someone who only sees your LID. */
	sharePhoneNumber: boolean
}

/** A sticker to react with. */
export type StickerReactionContent = {
	/** The key of the message to react to. */
	key: WAMessageKey
	/** The sticker, as WebP. */
	sticker: WAMediaUpload
	/** Whether the sticker moves. */
	isAnimated?: boolean
} & WithDimensions

/** A sticker someone reacted with. */
export type StickerReaction = {
	/** The key of the message they reacted to. */
	key: WAMessageKey
	/** The sticker. Download it with `downloadMediaMessage`. */
	sticker: proto.Message.IStickerMessage
}

type RequestPhoneNumber = {
	/** Asks someone whose LID you know for their phone number. */
	requestPhoneNumber: boolean
}

type RequestLocation = {
	/** Ask the recipient to share their location. */
	requestLocation: boolean
}

type AssociableMessage = {
	/** Link this message to a previously sent message by passing that message or its key. */
	association?: {
		/** How the two messages belong together. */
		type: WAMessageAssociationType
		/** The earlier message, or its key. */
		parent: WAMessageKey | WAMessage
	}
}

/**
 * An image, video, audio, sticker or file.
 *
 * @see https://baileys.wiki/messaging/media-messages
 */
export type AnyMediaMessageContent = (
	| ({
			/** The image. */
			image: WAMediaUpload
			/** Text under the image. */
			caption?: string
			/** A small JPEG as base64. Made from the image when missing, if `sharp` or `jimp` is installed. */
			jpegThumbnail?: string
			/** URL encoded in a QR code overlaid on the image. */
			qrUrl?: string
			/** Interactive overlays (links, locations, stickers) placed over the image. */
			annotations?: proto.IInteractiveAnnotation[]
	  } & Mentionable &
			Contextable &
			WithDimensions)
	| ({
			/** The video, as MP4. */
			video: WAMediaUpload
			/** Text under the video. */
			caption?: string
			/** Plays the video like a GIF: silent and in a loop. The file must still be MP4. */
			gifPlayback?: boolean
			/** Source of a GIF sent with `gifPlayback`; defaults to `NONE` (0) for GIFs. */
			gifAttribution?: proto.Message.VideoMessage.Attribution
			/** Description of the video for accessibility, as set by GIF providers. */
			accessibilityLabel?: string
			/** Interactive overlays (links, locations, stickers) placed over the video. */
			annotations?: proto.IInteractiveAnnotation[]
			/** A small JPEG as base64. Made from the video when missing, if `ffmpeg` is installed. */
			jpegThumbnail?: string
			/** Duration in seconds; read from the file when not set, as are width & height. */
			seconds?: number
			/** Send as a round video note. */
			ptv?: boolean
	  } & Mentionable &
			Contextable &
			WithDimensions)
	| {
			/** The audio. */
			audio: WAMediaUpload
			/** Send as a voice note. The audio should be mono Ogg Opus; see `convertAudio`. */
			ptt?: boolean
			/**
			 * With `ptt`, turns the audio into the format of WhatsApp's own voice notes: mono Ogg Opus at 16 kHz, with
			 * several frames in a packet. Audio that already has it is sent as it is, and only its start is checked for
			 * damage. Needs `ffmpeg`, unless the file is Ogg Opus and only has to be packed differently.
			 */
			convertAudio?: boolean
			/** Duration in seconds. Read from the file when not set. */
			seconds?: number
			/** The bars of a voice note: 64 values from 0 to 100. Made from the audio when missing, if `audio-decode` is installed. */
			waveform?: Uint8Array
	  }
	| ({
			/** The sticker, as WebP. */
			sticker: WAMediaUpload
			/** Whether the sticker moves. */
			isAnimated?: boolean
			/** Emojis the sticker stands for, space-separated. */
			emojis?: string
			/** Whether the sticker was generated by AI. */
			isAiSticker?: boolean
			/** Whether the sticker is a Lottie animation. */
			isLottie?: boolean
			/** Premium status of the sticker pack it came from. */
			premium?: number
			/** Sound to play with the sticker, at most 1 MB and 30 seconds. Other audio, such as MP3, is converted to Ogg Opus with `ffmpeg`. */
			sound?: WAMediaUpload
	  } & WithDimensions)
	| ({
			/** The file. */
			document: WAMediaUpload
			/** The kind of file, for example `'application/pdf'`. */
			mimetype: string
			/** The name people see. */
			fileName?: string
			/** Whether the document is a contact card sent over MMS. */
			contactVcard?: boolean
			/** Text under the file. */
			caption?: string
			/** Display title of the document; defaults to `fileName` as WhatsApp Web does. */
			title?: string
			/** JPEG thumbnail bytes or base64 string. */
			jpegThumbnail?: string | Uint8Array
			/**
			 * A picture of the first page. Baileys makes `jpegThumbnail` from it, and uploads a sharp version of up to
			 * 480 pixels, as WhatsApp Web does for a PDF. Needs `sharp` or `jimp`. Channels only get `jpegThumbnail`.
			 * The image can have up to 16 MB. If the preview fails or takes over 30 seconds, the document is sent without it.
			 */
			previewImage?: WAMediaUpload
			/** Number of pages (e.g. for PDF documents). */
			pageCount?: number
	  } & Mentionable &
			Contextable)
) & {
	/** The kind of file, for example `'image/png'`. Each kind of media has a default. */
	mimetype?: string
} & Editable &
	AssociableMessage & {
		/**
		 * The album this image or video belongs to.
		 *
		 * @deprecated Use `association: { type: 'MEDIA_ALBUM', parent: albumParentKey }` instead.
		 */
		albumParentKey?: WAMessageKey
	}

/** Your answer to a message with buttons. */
export type ButtonReplyInfo = {
	/** The text of the button. */
	displayText: string
	/** The ID of the button. */
	id: string
	/** The button's place, starting at 0. */
	index: number
	/** Index of the carousel card whose button was pressed (template replies only). */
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
	/** The text and buttons. */
	replyButtons: ReplyButtonsOptions
} & Mentionable &
	Contextable

/**
 * Text or media with template buttons, sent as a `templateMessage`.
 * WhatsApp shows templates only when they come from the Business API, so recipients usually
 * see nothing. Prefer `interactive` for new code.
 */
export type TemplateMessageContent = {
	/** The text and buttons. */
	template: TemplateOptions
} & Mentionable &
	Contextable

/** A single-select list, sent as a `listMessage`. Recipients reply with a `listResponseMessage`. */
export type ListMessageContent = {
	/** The text and rows. */
	list: ListOptions
} & Mentionable &
	Contextable

/** An `interactiveMessage` with native flow buttons or a carousel. */
export type InteractiveMessageContent = {
	/** The text, header and buttons. */
	interactive: InteractiveMessageOptions
} & Mentionable &
	Contextable

/** One sticker of a {@link StickerPackOptions} */
export type StickerPackSticker = {
	/** WebP image, at most 1 MB. Other image formats are converted when `sharp` is installed. */
	data: WAMediaUpload
	/** Emojis the sticker stands for; the pack can carry at most 180 in total. */
	emojis?: string[]
	/** What the sticker shows, for screen readers. */
	accessibilityLabel?: string
	/**
	 * Audio to play when the sticker is tapped, at most 256 KB and 10 seconds. Other audio, such as MP3,
	 * is converted to Ogg Opus with `ffmpeg`. Stickers with and without audio can be mixed in one pack.
	 */
	audio?: WAMediaUpload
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
 * 		stickers: [{ data: { url: './cat-1.webp' }, emojis: ['😺'], audio: { url: './meow.opus' } }]
 * 	}
 * })
 * ```
 */
export type StickerPackOptions = {
	/** The pack's name. */
	name: string
	/** Who made the pack. */
	publisher: string
	/** Tray icon of the pack; needs `sharp` or `jimp` unless it is already a PNG. */
	cover: WAMediaUpload
	/** 1 to 60 stickers. */
	stickers: StickerPackSticker[]
	/** The pack's description. */
	description?: string
	/** Letters, digits, `.`, `_` and `-`; a random ID is used when not set. */
	packId?: string
}

/** An invitation to a group, sent as a message. */
export type GroupInviteInfo = {
	/** The code from `groupInviteCode()`, or from a failed `groupParticipantsUpdate()`. */
	inviteCode: string
	/** When the invitation stops working, in Unix seconds. */
	inviteExpiration: number
	/** The text of the message. */
	text: string
	/** The group. */
	jid: string
	/** The group's name. */
	subject: string
	/** JPEG thumbnail bytes or base64 string; when omitted, Baileys fetches the group's preview picture if available. */
	jpegThumbnail?: Buffer | Uint8Array | string
	/** Defaults to a regular group; pass `PARENT` for a community. */
	groupType?: proto.Message.GroupInviteMessage.GroupType
}

/** A product to send as a message. `priceAmount1000` is the price times 1000. */
export type WASendableProduct = Omit<proto.Message.ProductMessage.IProductSnapshot, 'productImage'> & {
	/** The product's image. */
	productImage: WAMediaUpload
}

/** Any message that can be sent on its own, as opposed to one that changes another message. */
export type AnyRegularMessageContent = (
	| ({
			/** The text. `*bold*`, `_italic_`, `~strikethrough~` and monospace in backticks work. */
			text: string
			/** The link preview to show. Made from the first link when missing; `null` sends none. */
			linkPreview?: WAUrlInfo | null
	  } & Mentionable &
			Contextable &
			Editable)
	| AnyMediaMessageContent
	| {
			/** A sticker pack. */
			stickerPack: StickerPackOptions
	  }
	| {
			/** A sticker pack with sound, in the same shape as `stickerPack`; at least one sticker needs `audio`. */
			audioStickerPack: StickerPackOptions
	  }
	| {
			/** An event people can answer. */
			event: EventMessageOptions
	  }
	| ({
			/** A poll. */
			poll: PollMessageOptions
	  } & Mentionable &
			Contextable &
			Editable)
	| ({
			/** The start of an album. */
			album: AlbumMessageOptions
	  } & Contextable &
			Mentionable)
	| {
			/** One or more contacts, as vCards. */
			contacts: {
				/** The title of the message, for example `'2 contacts'`. */
				displayName?: string

				/** The contacts. Each has a `displayName` and a `vcard`. */
				contacts: proto.Message.IContactMessage[]
			}
	  }
	| {
			/** A place on the map. */
			location: WALocationMessage
	  }
	| {
			/** A reaction to a message. An empty `text` removes yours. */
			react: proto.Message.IReactionMessage
	  }
	| {
			/** A reaction with a sticker instead of an emoji. Delete the sent message to remove it. */
			stickerReaction: StickerReactionContent
	  }
	| {
			/** Your answer to a message with buttons. */
			buttonReply: ButtonReplyInfo
			/**
			 * Use `'template'` for quick replies of interactive messages and templates, and `'plain'` for the older
			 * `buttonsMessage`.
			 */
			type: 'template' | 'plain'
	  }
	| ({
			/** An invitation to a group. */
			groupInvite: GroupInviteInfo
	  } & Contextable &
			Mentionable)
	| ButtonsMessageContent
	| TemplateMessageContent
	| ListMessageContent
	| InteractiveMessageContent
	| ({
			/** Answer a native flow with an `interactiveResponseMessage`. */
			nativeFlowResponse: NativeFlowResponseOptions
	  } & Contextable)
	| {
			/** Your answer to a list. */
			listReply: Omit<proto.Message.IListResponseMessage, 'contextInfo'>
	  }
	| {
			/** The message to pin or unpin. */
			pin: WAMessageKey
			/** Whether to pin or unpin it. */
			type: proto.PinInChat.Type
			/**
			 * 24 hours, 7 days, 30 days
			 */
			time?: 86400 | 604800 | 2592000
	  }
	| {
			/** A product from a catalog. */
			product: WASendableProduct
			/** The business that owns the catalog. */
			businessOwnerJid?: string
			/** The text of the message. */
			body?: string
			/** Small text under the message. */
			footer?: string
	  }
	| SharePhoneNumber
	| RequestPhoneNumber
	| RequestLocation
) &
	ViewOnce &
	AssociableMessage

/**
 * Why WhatsApp does not let people forward a message:
 * - `no-content`: there is nothing to forward, for example because the message was deleted.
 * - `view-once`: it can only be opened once.
 * - `round-video`: it is a round video someone else sent.
 * - `live-location`: it is a location that still changes.
 * - `buttons`: it has buttons, a menu or a carousel.
 * - `kind`: messages of this kind can't be forwarded, for example polls, events, invites, orders and payments.
 */
export type ForwardBlockReason = 'no-content' | 'view-once' | 'round-video' | 'live-location' | 'buttons' | 'kind'

/** A comment on a post in the announcement group of a community. */
export type CommentOptions = {
	/** The post to comment on. It must be in the group you send to, and the LID of its author must be known. */
	key: WAMessageKey
	/** The text of the comment. */
	text: string
	/**
	 * The `messageContextInfo.messageSecret` of the post, 32 bytes. By default Baileys looks it up from the messages
	 * it has seen and from `getMessage`.
	 */
	messageSecret?: Uint8Array
}

/** A new caption for a photo, video or file you sent. The file itself is not sent again. */
export type CaptionEditOptions = {
	/** The message to change. You can edit your own messages for about 15 minutes. */
	key: WAMessageKey
	/** What the message is. */
	mediaType: 'image' | 'video' | 'document'
	/** The new caption. It can't be empty, because WhatsApp ignores an edit without one. */
	caption: string
}

/** What WhatsApp allows and shows when a message is forwarded. `getForwardInfo` returns it. */
export type ForwardInfo = {
	/** Whether the WhatsApp apps let people forward the message. */
	canForward: boolean
	/** Why they don't. Only set when `canForward` is `false`. */
	reason?: ForwardBlockReason
	/** Whether the message was forwarded to this chat. */
	isForwarded: boolean
	/** Whether the message was forwarded many times. The apps show it with two arrows. */
	isFrequentlyForwarded: boolean
	/** The forwarding score of a copy you forward. `0` means the copy is not shown as forwarded. */
	nextScore: number
}

/**
 * Everything `sendMessage()` can send. Use one form at a time.
 *
 * @see https://baileys.wiki/messaging/sending-messages
 */
export type AnyMessageContent =
	| {
			/** Send a protobuf message. Add `upload` to any media that still needs uploading. */
			raw: RawMessage
	  }
	| AnyRegularMessageContent
	| ({
			/** The message to forward. `getForwardInfo` tells whether WhatsApp lets people forward it. */
			forward: WAMessage
			/** Shows it as forwarded even if you wrote it. */
			force?: boolean
	  } & AssociableMessage)
	| {
			/** Delete your message or anyone's message in a group (admin required). */
			delete: WAMessageKey
	  }
	| {
			/** Add an option to an existing poll. */
			addPollOption: PollAddOptionOptions
	  }
	| {
			/** Vote in a poll, change your vote or remove it. */
			pollVote: PollVoteOptions
	  }
	| {
			/** Answer an event invitation. */
			eventResponse: EventResponseOptions
	  }
	| ({
			/**
			 * Change only the caption of a photo, video or file you sent. Use `edit` instead in channels, where the
			 * file has to be sent again.
			 */
			editCaption: CaptionEditOptions
	  } & Mentionable &
			Contextable)
	| {
			/** Comment on a post in the announcement group of a community. */
			comment: CommentOptions
	  }
	| {
			/** Edit or cancel an event you created (pass `isCancelled: true` to cancel). */
			eventEdit: EventEditOptions
	  }
	| {
			/** Keep a message in a chat with disappearing messages. */
			keep: WAMessageKey
	  }
	| {
			/** Undo `keep`, so the message disappears again. */
			unkeep: WAMessageKey
	  }
	| {
			/**
			 * Turns disappearing messages on or off in the chat. Give the time in seconds, `true` for 7 days, or `false`
			 * for off.
			 */
			disappearingMessagesInChat: boolean | number
	  }
	| {
			/**
			 * `true` turns on advanced chat privacy, which stops people from exporting the chat, saving its media
			 * automatically and using it with Meta AI. `false` turns it off.
			 */
			limitSharing: boolean
	  }
	| {
			/**
			 * Sets the theme everyone in the group or private chat sees, or removes it with `false`. In a group where only
			 * admins can edit the group info, you must be an admin.
			 *
			 * @see https://baileys.wiki/messaging/chat-themes
			 */
			chatTheme: ChatThemeOptions | false
	  }

/** Only the members of a group. */
export type GroupMetadataParticipants = Pick<GroupMetadata, 'participants'>

type MinimalRelayOptions = {
	/** The ID of the message. By default Baileys makes one. */
	messageId?: string
	/** Use `cachedGroupMetadata` for the group's members. `false` asks WhatsApp for them. Defaults to `true`. */
	useCachedGroupMetadata?: boolean
	/** Mark a newsletter post as subscriber-only. Omit for ordinary posts. */
	newsletterSubscriberOnly?: boolean
}

/** Options for `relayMessage()`. */
export type MessageRelayOptions = MinimalRelayOptions & {
	/** Send to this device only. Baileys uses it when one device couldn't decrypt a message. */
	participant?: {
		/** The device to send to. */
		jid: string
		/** Which retry this is, starting at 1. */
		count: number
	}
	/** More attributes for the message's stanza. */
	additionalAttributes?: { [_: string]: string }
	/** More nodes to add to the message's stanza. */
	additionalNodes?: BinaryNode[]
	/** Use the cached device lists of the recipients. `false` asks WhatsApp for them. Defaults to `true`. */
	useUserDevicesCache?: boolean
	/** The people who can see a status sent to `status@broadcast`. */
	statusJidList?: string[]
	/** Mark the stanza as a group status (`<meta is_group_status="true">`); the jid must be a group. */
	groupStatus?: boolean
}

/** Options for `sock.sendGroupHistory`. */
export type SendGroupHistoryOptions = {
	/**
	 * Send the MessageHistoryNotice to the whole group after the bundle is acknowledged,
	 * so other members know these receivers already got the history (default true, as WA Web)
	 */
	sendNotice?: boolean
	/** Maximum number of messages in the bundle (default and WA Web limit: 100; larger values are capped). */
	limit?: number
	/** Only share messages newer than this many seconds (default and WA Web limit: 30 days; larger values are capped). */
	timeLimitSeconds?: number
	/** Timeout for the bundle upload. */
	mediaUploadTimeoutMs?: number
	/**
	 * Messages currently pinned in the group, most recently pinned first. A pin older than the
	 * time window goes in as an out-of-window pin, as WA Web does (text-like messages only).
	 */
	pinnedMessages?: WAMessage[]
	/**
	 * Comments on the shared messages, sent in the bundle's `commentMessages` (WA Web does not fill this yet).
	 * Comments whose `commentMetadata.commentParentKey` is not a bundled message are left out.
	 */
	commentMessages?: WAMessage[]
	/** The chat theme message, sent as the bundle's `themeMessage` (WA Web does not fill this yet). */
	themeMessage?: WAMessage
	/**
	 * Options added to shared polls: messages with `pollAddOption` and a
	 * `messageContextInfo.messageAssociation.parentMessageKey` pointing at the poll.
	 * They go into the bundle's poll add-option lists.
	 */
	pollAddOptionMessages?: WAMessage[]
}

/** Result of `sock.sendGroupHistory`. */
export type SendGroupHistoryResult = {
	/** The MessageHistoryBundle message, sent only to the receivers and my other devices. */
	bundle: WAMessage
	/** The MessageHistoryNotice message sent to the group, unless `sendNotice` was false or it failed. */
	notice?: WAMessage
	/**
	 * Set when the server accepted the bundle but relaying the notice failed. Only errors seen
	 * while relaying are reported; the notice's own server ack is not awaited
	 */
	noticeError?: Error
	/**
	 * Keys of the in-window messages that went into the bundle, newest first. Out-of-window pins,
	 * comments, the theme and poll add-option messages are not listed.
	 */
	sharedMessageKeys: WAMessageKey[]
}

/** The list a status was shared with, as its viewers see it. A list from `customLists` works too. */
export type StatusAudience = {
	/** The list's name. Viewers see "Close friends" in their own language without one. */
	name?: string | null
	/** The list's emoji. Viewers see a star without one. */
	emoji?: string | null
}

/** Changes to the outgoing stanza or payload, kept for retries while the message is in the recent message cache. */
export type MessageSendOverrides = Pick<
	MiscMessageGenerationOptions,
	'additionalAttributes' | 'additionalNodes' | 'patchMessageBeforeSending'
>

/**
 * Options for `sendMessage()`.
 *
 * @see https://baileys.wiki/messaging/sending-messages
 */
export type MiscMessageGenerationOptions = MinimalRelayOptions & {
	/**
	 * Escape hatch for extra stanza attributes. Your values override derived ones such as `edit` and `type`.
	 * Set the ID with `messageId` and the destination with the chat JID. Baileys refuses these and the other
	 * attributes that pick the recipient or describe the encryption, such as `participant` and `recipient`.
	 */
	additionalAttributes?: BinaryNode['attrs']
	/**
	 * Escape hatch for extra stanza children. A `biz` or `bot` replaces the generated node. Your `meta` attributes
	 * override generated ones. Baileys reserves transport nodes such as `enc` and `participants`.
	 */
	additionalNodes?: BinaryNode[]
	/**
	 * Changes this message after the socket's hook. Each recipient chosen by the socket hook gets its own call.
	 * A retry from the recent message cache runs both hooks again. After eviction or a restart, `getMessage`
	 * supplies only the content. Use the socket-wide hook for changes that must survive a restart.
	 */
	patchMessageBeforeSending?: SocketConfig['patchMessageBeforeSending']
	/** The time of the message. Defaults to now. */
	timestamp?: Date
	/**
	 * The message to reply to: its `key`, and its content in `message`. Without content there is nothing to
	 * quote, so the message goes out without the quote and the `logger`, if there is one, gets a warning.
	 */
	quoted?: WAMessage
	/** Disappearing messages settings. */
	ephemeralExpiration?: number | string
	/** When the chat timer was set, in Unix seconds. Pair with a zero expiration to carry an explicit switch off. */
	ephemeralSettingTimestamp?: number
	/** Who set the disappearing timer and how it changed, as carried in the message context. */
	disappearingMode?: proto.IDisappearingMode
	/**
	 * How long to wait for a media upload, in milliseconds.
	 * On Node.js it is how long an upload may go without network activity before the next host is tried
	 * (default 60 seconds, 0 turns it off). On other runtimes it is the total time allowed (no default).
	 */
	mediaUploadTimeoutMs?: number
	/** The people who can see a status sent to `status@broadcast`. */
	statusJidList?: string[]
	/** Background color for a text or voice note status: `#RRGGBB`, `#AARRGGBB` or a number (`0xAARRGGBB`). */
	backgroundColor?: string | number
	/** The font of a text status. */
	font?: number
	/** The message goes to a broadcast list or is a status. */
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
	 * Marks a status sent to `status@broadcast` as shared with a list, such as close friends. Viewers see the purple
	 * ring and the list's name and emoji. Only `statusJidList` decides who gets the status.
	 */
	statusAudience?: StatusAudience
	/**
	 * Schedule the message to be posted at this time (a `Date` or unix seconds) instead of now.
	 * Only text, or one image or video that is not view once, can be scheduled, in individual chats and groups.
	 * The message is sent now, encrypted, and WhatsApp posts it at that time
	 */
	scheduledTimestamp?: Date | number
}
/** Options for `generateWAMessageFromContent()`. */
export type MessageGenerationOptionsFromContent = MiscMessageGenerationOptions & {
	/** Your own JID. */
	userJid: string
	/** Your own LID. Names you when you reply to your own message in a chat that uses LIDs. */
	userLid?: string
	/** Gets a warning when the quote is left out. */
	logger?: ILogger
}

/** Uploads an encrypted file to WhatsApp and gives back where it is. `sock.waUploadToServer` is one. */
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

/** Options for preparing a file to send. */
export type MediaGenerationOptions = {
	/** Gets warnings and debug messages. */
	logger?: ILogger
	/** Encrypts and uploads the file as another kind of media. */
	mediaTypeOverride?: MediaType
	/** Uploads the file. */
	upload: WAMediaUploadFunction
	/** Cache media so it does not have to be uploaded again. */
	mediaCache?: CacheStore

	/**
	 * How long to wait for a media upload, in milliseconds. On Node.js it is how long an upload may go without network
	 * activity before the next host is tried (default 60 seconds, 0 turns it off). On other runtimes it is the total
	 * time allowed (no default).
	 */
	mediaUploadTimeoutMs?: number

	/** Options for the requests that fetch files by link. */
	options?: HttpRequestOptions

	/** The background of a voice note status: `#RRGGBB`, `#AARRGGBB` or a number. */
	backgroundColor?: string | number

	/** The font of a text status. */
	font?: number
}
/** Options for `generateWAMessageContent()`. */
export type MessageContentGenerationOptions = MediaGenerationOptions & {
	/** Makes the preview of a link. Without it, links have no preview. */
	getUrlInfo?: (text: string) => Promise<WAUrlInfo | undefined>
	/** Finds a group's picture, for group invitations. */
	getProfilePicUrl?: (jid: string, type: 'image' | 'preview') => Promise<string | undefined>
	/** Makes a call link, for events with a call. */
	getCallLink?: (type: 'audio' | 'video', event?: { startTime: number }) => Promise<string | undefined>
	/** The chat the message goes to. */
	jid?: string
}
/** Options for `generateWAMessage()`. */
export type MessageGenerationOptions = MessageContentGenerationOptions & MessageGenerationOptionsFromContent

/**
 * How messages in `messages.upsert` got there. `'notify'`: they arrived while you are online, your phone sent a
 * message again that could not be read, or, usually, a scheduled message was posted. `'append'`: this socket sent them, they waited
 * while you were offline, or they tell you about a group change or carry a channel post that came as a notification.
 * Check `key.fromMe` to tell your own messages apart.
 */
export type MessageUpsertType = 'append' | 'notify'

/** When one person received, read and played a message. */
export type MessageUserReceipt = proto.IUserReceipt

/** A change to a message. */
export type WAMessageUpdate = {
	/** What changed. */
	update: Partial<WAMessage>
	/** The message. */
	key: WAMessageKey
}

/** A place in a chat's history: before or after a message. */
export type WAMessageCursor =
	| {
			/** The messages before this one. */
			before: WAMessageKey | undefined
	  }
	| {
			/** The messages after this one. */
			after: WAMessageKey | undefined
	  }

/** News about who received, read or played a message. */
export type MessageUserReceiptUpdate = {
	/** The message. */
	key: WAMessageKey
	/** The person, and when they received, read or played it. */
	receipt: MessageUserReceipt
}

/** The keys that encrypt a file, made from its `mediaKey`. */
export type MediaDecryptionKeyInfo = {
	/** The initialization vector. */
	iv: Uint8Array
	/** The AES key. */
	cipherKey: Uint8Array
	/** The key that signs the file. */
	macKey?: Uint8Array
}

/** The parts of a message that place it in a chat: its key and time. */
export type MinimalMessage = Pick<WAMessage, 'key' | 'messageTimestamp'>
