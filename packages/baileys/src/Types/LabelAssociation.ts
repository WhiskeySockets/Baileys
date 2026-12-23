/** Association type */
export enum LabelAssociationType {
	/** The label is on a chat. */
	Chat = 'label_jid',
	/** The label is on a message. */
	Message = 'label_message'
}

/** The values of {@link LabelAssociationType} as strings. */
export type LabelAssociationTypes = `${LabelAssociationType}`

/** Association for chat */
export interface ChatLabelAssociation {
	/** Always {@link LabelAssociationType.Chat}. */
	type: LabelAssociationType.Chat
	/** The chat. */
	chatId: string
	/** The label. */
	labelId: string
}

/** Association for message */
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

/** Body for add/remove chat label association action */
export interface ChatLabelAssociationActionBody {
	/** The label. */
	labelId: string
}

/** body for add/remove message label association action */
export interface MessageLabelAssociationActionBody {
	/** The label. */
	labelId: string
	/** The message. */
	messageId: string
}
