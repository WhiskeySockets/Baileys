import type { proto } from 'protococktail'

export interface Label {
	/** Label uniq ID */
	id: string
	/** Label name */
	name: string
	/** Label color ID */
	color: number
	/** Is label has been deleted */
	deleted: boolean
	/** WhatsApp has 5 predefined labels (New customer, New order & etc) */
	predefinedId?: string
	/** Kind of list the label is, such as a custom label, favorites or unread */
	type?: proto.SyncActionValue.LabelEditAction.ListType
	/** Whether the list is turned on */
	isActive?: boolean
	/** Whether WhatsApp manages the label, so it can't be edited */
	isImmutable?: boolean
	/** Position of the label in the list order */
	orderIndex?: number
}

export interface LabelActionBody {
	id: string
	/** Label name */
	name?: string
	/** Label color ID */
	color?: number
	/** Is label has been deleted */
	deleted?: boolean
	/** WhatsApp has 5 predefined labels (New customer, New order & etc) */
	predefinedId?: number
}

/** WhatsApp has 20 predefined colors */
export enum LabelColor {
	Color1 = 0,
	Color2,
	Color3,
	Color4,
	Color5,
	Color6,
	Color7,
	Color8,
	Color9,
	Color10,
	Color11,
	Color12,
	Color13,
	Color14,
	Color15,
	Color16,
	Color17,
	Color18,
	Color19,
	Color20
}
