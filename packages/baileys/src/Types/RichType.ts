import type { proto } from 'protococktail'

/** Highlight kinds for a rich response code block, matching the WA proto values */
export enum CodeHighlightType {
	DEFAULT = 0,
	KEYWORD = 1,
	METHOD = 2,
	STRING = 3,
	NUMBER = 4,
	COMMENT = 5
}

/** Submessage kinds of an `AIRichResponseMessage`, matching the WA proto values */
export enum RichSubMessageType {
	UNKNOWN = 0,
	GRID_IMAGE = 1,
	TEXT = 2,
	INLINE_IMAGE = 3,
	TABLE = 4,
	CODE = 5,
	DYNAMIC = 6,
	MAP = 7,
	LATEX = 8,
	CONTENT_ITEMS = 9
}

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
