import { proto } from 'protococktail'

const { AssociationType } = proto.MessageAssociation

export const messageAssociationTypes = {
	/** A child with an unspecified relationship. WhatsApp Web receives this type only. */
	UNKNOWN: AssociationType.UNKNOWN,
	/** An image or video belonging to an album. WhatsApp Web sends this type. */
	MEDIA_ALBUM: AssociationType.MEDIA_ALBUM,
	/** A plugin message linked to a bot message. WhatsApp Web sends this type. */
	BOT_PLUGIN: AssociationType.BOT_PLUGIN,
	/** A cover image for an event. This type is absent from WhatsApp Web's client association enum. */
	EVENT_COVER_IMAGE: AssociationType.EVENT_COVER_IMAGE,
	/** A poll linked to a status. This type is absent from WhatsApp Web's client association enum. */
	STATUS_POLL: AssociationType.STATUS_POLL,
	/** An HD copy of a video. WhatsApp Web receives this type only. */
	HD_VIDEO_DUAL_UPLOAD: AssociationType.HD_VIDEO_DUAL_UPLOAD,
	/** An external reshare linked to a status. This type is absent from WhatsApp Web's client association enum. */
	STATUS_EXTERNAL_RESHARE: AssociationType.STATUS_EXTERNAL_RESHARE,
	/** An image for a poll option. Use the option name as its caption. */
	MEDIA_POLL: AssociationType.MEDIA_POLL,
	/** An Add Yours prompt linked to a status. This type is absent from WhatsApp Web's client association enum. */
	STATUS_ADD_YOURS: AssociationType.STATUS_ADD_YOURS,
	/** A notification linked to a status. This type is absent from WhatsApp Web's client association enum. */
	STATUS_NOTIFICATION: AssociationType.STATUS_NOTIFICATION,
	/** An HD copy of an image. WhatsApp Web sends this type. */
	HD_IMAGE_DUAL_UPLOAD: AssociationType.HD_IMAGE_DUAL_UPLOAD,
	/** A sticker annotating or reacting to a message. WhatsApp Web receives this type only. */
	STICKER_ANNOTATION: AssociationType.STICKER_ANNOTATION,
	/** The motion component of a photo. This type is absent from WhatsApp Web's client association enum. */
	MOTION_PHOTO: AssociationType.MOTION_PHOTO,
	/** A link action tied to a status. This type is absent from WhatsApp Web's client association enum. */
	STATUS_LINK_ACTION: AssociationType.STATUS_LINK_ACTION,
	/** A message linked to the parent for viewing all replies. This type is absent from WhatsApp Web's client association enum. */
	VIEW_ALL_REPLIES: AssociationType.VIEW_ALL_REPLIES,
	/** An AI Imagine Add Yours prompt linked to a status. This type is absent from WhatsApp Web's client association enum. */
	STATUS_ADD_YOURS_AI_IMAGINE: AssociationType.STATUS_ADD_YOURS_AI_IMAGINE,
	/** A question linked to a status. This type is absent from WhatsApp Web's client association enum. */
	STATUS_QUESTION: AssociationType.STATUS_QUESTION,
	/** A Diwali Add Yours prompt linked to a status. This type is absent from WhatsApp Web's client association enum. */
	STATUS_ADD_YOURS_DIWALI: AssociationType.STATUS_ADD_YOURS_DIWALI,
	/** A reaction to a status. This type is absent from WhatsApp Web's client association enum. */
	STATUS_REACTION: AssociationType.STATUS_REACTION,
	/** An HEVC-encoded copy of a video. WhatsApp Web receives this type only. */
	HEVC_VIDEO_DUAL_UPLOAD: AssociationType.HEVC_VIDEO_DUAL_UPLOAD,
	/** A new option for an existing poll. WhatsApp Web receives this type only; Baileys sends it with addPollOption. */
	POLL_ADD_OPTION: AssociationType.POLL_ADD_OPTION,
	/** An AV1-encoded copy of a video. WhatsApp Web receives this type only. */
	AV1_VIDEO_DUAL_UPLOAD: AssociationType.AV1_VIDEO_DUAL_UPLOAD,
	/** An HD copy of a video prepared for streaming. WhatsApp Web recognizes the name on receive. */
	STREAMED_HD_VIDEO_DUAL_UPLOAD: AssociationType.STREAMED_HD_VIDEO_DUAL_UPLOAD,
	/** The original-quality copy of a video. WhatsApp Web receives this type only. */
	ORIGINAL_VIDEO_DUAL_UPLOAD: AssociationType.ORIGINAL_VIDEO_DUAL_UPLOAD,
	/** The original-quality copy of an image. WhatsApp Web receives this type only. */
	ORIGINAL_IMAGE_DUAL_UPLOAD: AssociationType.ORIGINAL_IMAGE_DUAL_UPLOAD,
	/** An HEVC copy of a video prepared for streaming. WhatsApp Web recognizes the name on receive. */
	STREAMED_HEVC_VIDEO_DUAL_UPLOAD: AssociationType.STREAMED_HEVC_VIDEO_DUAL_UPLOAD,
	/** An AVIF-encoded copy of an image. WhatsApp Web recognizes the name on receive. */
	AVIF_IMAGE_DUAL_UPLOAD: AssociationType.AVIF_IMAGE_DUAL_UPLOAD
} satisfies Record<keyof typeof AssociationType, number>

/**
 * WhatsApp association names. `HD` is a shortcut for an HD image or video copy.
 * Baileys writes pass-through types as given and the receiving client decides how to handle them.
 */
export type WAMessageAssociationType = keyof typeof messageAssociationTypes | 'HD'
