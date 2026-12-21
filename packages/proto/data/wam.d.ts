/** WAM (WhatsApp metrics) definitions from WhatsApp Web. */

export type WamPrimitiveType = 'boolean' | 'integer' | 'number' | 'string' | 'timer'
/** A primitive, or an enum named in `enums` (without the WAWebWamEnum prefix). */
export type WamType = WamPrimitiveType | { enum: string }
export type WamChannel = 'regular' | 'private' | 'realtime'

export interface WamEventDefinition {
	id: number
	/** Sampling weights for debug, internal and release builds, in that order. */
	weights: readonly number[]
	channel: WamChannel
	privateStatsId?: number
	props: Readonly<Record<string, { id: number; type: WamType }>>
}

export interface WamGlobalDefinition {
	id: number
	type: WamType
	channels: readonly WamChannel[]
}

/** Event name -> definition. */
export declare const events: Readonly<Record<string, WamEventDefinition>>
/** Global attribute name -> definition. */
export declare const globals: Readonly<Record<string, WamGlobalDefinition>>
/** Enum name -> member name -> value. */
export declare const enums: Readonly<Record<string, Readonly<Record<string, number>>>>

declare const data: { events: typeof events; globals: typeof globals; enums: typeof enums }
export default data
