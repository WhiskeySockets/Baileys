import type { proto } from 'protococktail'

/** A label or list for sorting chats. */
export interface Label {
	/** The label's ID. */
	id: string
	/** The label's name. */
	name: string
	/** The label's color, from {@link LabelColor}. */
	color: number
	/** Whether the label was deleted. */
	deleted: boolean
	/** The number of one of WhatsApp's five ready-made labels, such as "New customer" and "New order". */
	predefinedId?: string
	/** The kind of list, such as a custom label, favorites or unread. */
	type?: proto.SyncActionValue.LabelEditAction.ListType
	/** Whether the list is turned on. */
	isActive?: boolean
	/** Whether WhatsApp manages the label, so you can't edit it. */
	isImmutable?: boolean
	/** The label's place among the others. */
	orderIndex?: number
}

/** A label to create or change with `addLabel()`. */
export interface LabelActionBody {
	/** The label's ID. A new ID makes a new label. */
	id: string
	/** The label's name. */
	name?: string
	/** The label's color, from {@link LabelColor}. */
	color?: number
	/** `true` deletes the label. */
	deleted?: boolean
	/** The number of one of WhatsApp's five ready-made labels, such as "New customer" and "New order". */
	predefinedId?: number
	/** The kind of list to preserve on edits. Omitted on deletion. */
	type?: proto.SyncActionValue.LabelEditAction.ListType
	/** Whether the list is active. Omitted on deletion. */
	isActive?: boolean
}

/** The 20 colors a label can have. */
export enum LabelColor {
	/** Color 1 of 20. */
	Color1 = 0,
	/** Color 2 of 20. */
	Color2,
	/** Color 3 of 20. */
	Color3,
	/** Color 4 of 20. */
	Color4,
	/** Color 5 of 20. */
	Color5,
	/** Color 6 of 20. */
	Color6,
	/** Color 7 of 20. */
	Color7,
	/** Color 8 of 20. */
	Color8,
	/** Color 9 of 20. */
	Color9,
	/** Color 10 of 20. */
	Color10,
	/** Color 11 of 20. */
	Color11,
	/** Color 12 of 20. */
	Color12,
	/** Color 13 of 20. */
	Color13,
	/** Color 14 of 20. */
	Color14,
	/** Color 15 of 20. */
	Color15,
	/** Color 16 of 20. */
	Color16,
	/** Color 17 of 20. */
	Color17,
	/** Color 18 of 20. */
	Color18,
	/** Color 19 of 20. */
	Color19,
	/** Color 20 of 20. */
	Color20
}
