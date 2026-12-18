import { proto } from 'protococktail'

/** Highlight kinds for a rich response code block, matching the WA proto values */
export enum CodeHighlightType {
	DEFAULT = 0,
	KEYWORD = 1,
	METHOD = 2,
	STRING = 3,
	NUMBER = 4,
	COMMENT = 5
}

/** Submessage kinds of an `AIRichResponseMessage`, aliasing the WA proto values */
export const RichSubMessageType = {
	UNKNOWN: proto.AIRichResponseSubMessageType.AI_RICH_RESPONSE_UNKNOWN,
	GRID_IMAGE: proto.AIRichResponseSubMessageType.AI_RICH_RESPONSE_GRID_IMAGE,
	TEXT: proto.AIRichResponseSubMessageType.AI_RICH_RESPONSE_TEXT,
	INLINE_IMAGE: proto.AIRichResponseSubMessageType.AI_RICH_RESPONSE_INLINE_IMAGE,
	TABLE: proto.AIRichResponseSubMessageType.AI_RICH_RESPONSE_TABLE,
	CODE: proto.AIRichResponseSubMessageType.AI_RICH_RESPONSE_CODE,
	DYNAMIC: proto.AIRichResponseSubMessageType.AI_RICH_RESPONSE_DYNAMIC,
	MAP: proto.AIRichResponseSubMessageType.AI_RICH_RESPONSE_MAP,
	LATEX: proto.AIRichResponseSubMessageType.AI_RICH_RESPONSE_LATEX,
	CONTENT_ITEMS: proto.AIRichResponseSubMessageType.AI_RICH_RESPONSE_CONTENT_ITEMS
} as const
export type RichSubMessageType = (typeof RichSubMessageType)[keyof typeof RichSubMessageType]

export type RichCodeBlock = {
	highlightType: CodeHighlightType
	codeContent: string
}

export type RichTableRow = {
	isHeading?: boolean
	items: string[]
}

export type RichLinkSource = {
	displayName?: string
	subtitle?: string
	url?: string
}

export type RichLink = {
	text: string
	title?: string
	/** Omitted from the message when not set; never filled in for you */
	url?: string
	displayName?: string
	sources?: RichLinkSource[]
}

/** Citation entity carried in the unified response JSON of a text submessage */
export type RichInlineEntity = {
	key: string
	metadata: Record<string, unknown>
}

export type RichSubMessageInput =
	| { text: string; inlineEntities?: RichInlineEntity[] }
	| { code: RichCodeBlock[]; language?: string }
	| { table: RichTableRow[]; title?: string }
	| { items: proto.AIRichResponseContentItemsMetadata.IAIRichResponseContentItemMetadata[] }
	| {
			inlineImage: string
			imageText?: string
			alignment?: proto.AIRichResponseInlineImageMetadata.AIRichResponseImageAlignment
			tapLinkUrl?: string
	  }
	| { latex: proto.AIRichResponseLatexMetadata.IAIRichResponseLatexExpression[]; text?: string }

/**
 * A rich response message: text, code blocks, tables and cited links in one
 * `richResponseMessage`. Set `submessages` for full control, or the flat fields
 * for the common shapes.
 */
export type RichResponseOptions = {
	submessages?: RichSubMessageInput[]
	headerText?: string
	contentText?: string
	footerText?: string
	disclaimerText?: string
	code?: string
	language?: string
	table?: string[][]
	title?: string
	noHeading?: boolean
	links?: RichLink[]
	items?: proto.AIRichResponseContentItemsMetadata.IAIRichResponseContentItemMetadata[]
	inlineImage?: string
	imageText?: string
	alignment?: proto.AIRichResponseInlineImageMetadata.AIRichResponseImageAlignment
	tapLinkUrl?: string
	latex?: proto.AIRichResponseLatexMetadata.IAIRichResponseLatexExpression[]
	latexText?: string
}
