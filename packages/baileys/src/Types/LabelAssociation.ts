/** What a label is on. */
export enum LabelAssociationType {
	/** The label is on a chat. */
	Chat = 'label_jid',
	/** The label is on a message. */
	Message = 'label_message'
}

/** The values of {@link LabelAssociationType} as strings. */
export type LabelAssociationTypes = `${LabelAssociationType}`

/** A label on a chat. */
export interface ChatLabelAssociation {
	/** Always {@link LabelAssociationType.Chat}. */
	type: LabelAssociationType.Chat
	/** The chat. */
	chatId: string
	/** The label. */
	labelId: string
}

/** A label on a message. */
export interface MessageLabelAssociation {
	/** Always {@link LabelAssociationType.Message}. */
	type: LabelAssociationType.Message
	/** The chat the message is in. */
	chatId: string
	/** The message. */
	messageId: string
	/** The label. */
	labelId: string
}

/** A label on a chat or on a message. */
export type LabelAssociation = ChatLabelAssociation | MessageLabelAssociation

/** Which label to put on a chat, or take off. */
export interface ChatLabelAssociationActionBody {
	/** The label. */
	labelId: string
}

/** Which label to put on a message, or take off. */
export interface MessageLabelAssociationActionBody {
	/** The label. */
	labelId: string
	/** The message. */
	messageId: string
}
