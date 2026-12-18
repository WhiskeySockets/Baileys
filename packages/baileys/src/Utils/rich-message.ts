import { randomUUID } from 'crypto'
import { proto } from 'protococktail'
import {
	CodeHighlightType,
	type RichCodeBlock,
	type RichInlineEntity,
	type RichResponseOptions,
	type RichSubMessageInput,
	RichSubMessageType
} from '../Types/RichType'

/** Lexer for rich response code blocks: comment, string, method, word, number, other */
export const LEXER_REGEX =
	/(\/\/.*|\/\*[\s\S]*?\*\/|#.*)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`[\s\S]*?`)|(\b[a-zA-Z_]\w*\b)(?=\s*\()|(\b[a-zA-Z_]\w*\b)|(\b\d+(?:\.\d+)?\b)|(\s+|[^\w\s])/g

const CPP_KEYWORDS = new Set<string>([
	'alignas',
	'alignof',
	'and',
	'and_eq',
	'asm',
	'auto',
	'bitand',
	'bitor',
	'bool',
	'break',
	'case',
	'catch',
	'char',
	'class',
	'compl',
	'concept',
	'const',
	'consteval',
	'constexpr',
	'constinit',
	'const_cast',
	'continue',
	'co_await',
	'co_return',
	'co_yield',
	'decltype',
	'default',
	'delete',
	'do',
	'double',
	'dynamic_cast',
	'else',
	'enum',
	'explicit',
	'export',
	'extern',
	'false',
	'float',
	'for',
	'friend',
	'goto',
	'if',
	'inline',
	'int',
	'long',
	'mutable',
	'namespace',
	'new',
	'noexcept',
	'not',
	'not_eq',
	'nullptr',
	'operator',
	'or',
	'or_eq',
	'private',
	'protected',
	'public',
	'register',
	'reinterpret_cast',
	'requires',
	'return',
	'short',
	'signed',
	'sizeof',
	'static',
	'static_assert',
	'static_cast',
	'struct',
	'switch',
	'template',
	'this',
	'thread_local',
	'throw',
	'true',
	'try',
	'typedef',
	'typeid',
	'typename',
	'union',
	'unsigned',
	'using',
	'virtual',
	'void',
	'volatile',
	'wchar_t',
	'while',
	'xor',
	'xor_eq'
])
const CSS_KEYWORDS = new Set<string>([
	'import',
	'media',
	'font-face',
	'keyframes',
	'supports',
	'charset',
	'important',
	'root',
	'hover',
	'active',
	'focus',
	'visited',
	'before',
	'after',
	'not',
	'nth-child',
	'first-child',
	'last-child',
	'only-child',
	'none',
	'inherit',
	'initial',
	'unset',
	'auto',
	'transparent',
	'currentcolor'
])
const GO_KEYWORDS = new Set<string>([
	'break',
	'default',
	'func',
	'interface',
	'select',
	'case',
	'defer',
	'go',
	'map',
	'struct',
	'chan',
	'else',
	'goto',
	'package',
	'switch',
	'const',
	'fallthrough',
	'if',
	'range',
	'type',
	'continue',
	'for',
	'import',
	'return',
	'var',
	'true',
	'false',
	'nil'
])
const HTML_KEYWORDS = new Set<string>([
	'html',
	'head',
	'body',
	'title',
	'meta',
	'link',
	'script',
	'style',
	'header',
	'footer',
	'main',
	'section',
	'article',
	'aside',
	'nav',
	'div',
	'span',
	'h1',
	'h2',
	'h3',
	'h4',
	'h5',
	'h6',
	'p',
	'a',
	'img',
	'ul',
	'ol',
	'li',
	'table',
	'tr',
	'td',
	'th',
	'thead',
	'tbody',
	'form',
	'input',
	'button',
	'select',
	'textarea',
	'label',
	'option',
	'canvas',
	'svg',
	'iframe',
	'video',
	'audio',
	'source'
])
const JS_KEYWORDS = new Set<string>([
	'import',
	'export',
	'from',
	'default',
	'as',
	'const',
	'let',
	'var',
	'function',
	'class',
	'extends',
	'new',
	'return',
	'if',
	'else',
	'for',
	'while',
	'do',
	'switch',
	'case',
	'break',
	'continue',
	'try',
	'catch',
	'finally',
	'throw',
	'async',
	'await',
	'yield',
	'typeof',
	'instanceof',
	'in',
	'of',
	'delete',
	'void',
	'true',
	'false',
	'null',
	'undefined',
	'NaN',
	'Infinity',
	'this',
	'super',
	'static',
	'get',
	'set',
	'debugger',
	'with'
])
const PYTHON_KEYWORDS = new Set<string>([
	'import',
	'from',
	'as',
	'def',
	'class',
	'return',
	'if',
	'elif',
	'else',
	'for',
	'while',
	'break',
	'continue',
	'try',
	'except',
	'finally',
	'raise',
	'with',
	'yield',
	'lambda',
	'pass',
	'del',
	'global',
	'nonlocal',
	'assert',
	'True',
	'False',
	'None',
	'and',
	'or',
	'not',
	'in',
	'is',
	'async',
	'await',
	'self',
	'print'
])
const RUST_KEYWORDS = new Set<string>([
	'as',
	'break',
	'const',
	'continue',
	'crate',
	'else',
	'enum',
	'extern',
	'false',
	'fn',
	'for',
	'if',
	'impl',
	'in',
	'let',
	'loop',
	'match',
	'mod',
	'move',
	'mut',
	'pub',
	'ref',
	'return',
	'self',
	'Self',
	'static',
	'struct',
	'super',
	'trait',
	'true',
	'type',
	'unsafe',
	'use',
	'where',
	'while',
	'async',
	'await',
	'dyn',
	'abstract',
	'become',
	'box',
	'do',
	'final',
	'macro',
	'override',
	'priv',
	'typeof',
	'unsized',
	'virtual',
	'yield',
	'try'
])
const C_KEYWORDS = new Set<string>([
	'auto',
	'break',
	'case',
	'char',
	'const',
	'continue',
	'default',
	'do',
	'double',
	'else',
	'enum',
	'extern',
	'float',
	'for',
	'goto',
	'if',
	'inline',
	'int',
	'long',
	'register',
	'restrict',
	'return',
	'short',
	'signed',
	'sizeof',
	'static',
	'struct',
	'switch',
	'typedef',
	'union',
	'unsigned',
	'void',
	'volatile',
	'while',
	'_Alignas',
	'_Alignof',
	'_Atomic',
	'_Bool',
	'_Complex',
	'_Generic',
	'_Imaginary',
	'_Noreturn',
	'_Static_assert',
	'_Thread_local'
])
const CSHARP_KEYWORDS = new Set<string>([
	'abstract',
	'as',
	'base',
	'bool',
	'break',
	'byte',
	'case',
	'catch',
	'char',
	'checked',
	'class',
	'const',
	'continue',
	'decimal',
	'default',
	'delegate',
	'do',
	'double',
	'else',
	'enum',
	'event',
	'explicit',
	'extern',
	'false',
	'finally',
	'fixed',
	'float',
	'for',
	'foreach',
	'goto',
	'if',
	'implicit',
	'in',
	'int',
	'interface',
	'internal',
	'is',
	'lock',
	'long',
	'namespace',
	'new',
	'null',
	'object',
	'operator',
	'out',
	'override',
	'params',
	'private',
	'protected',
	'public',
	'readonly',
	'ref',
	'return',
	'sbyte',
	'sealed',
	'short',
	'sizeof',
	'stackalloc',
	'static',
	'string',
	'struct',
	'switch',
	'this',
	'throw',
	'true',
	'try',
	'typeof',
	'uint',
	'ulong',
	'unchecked',
	'unsafe',
	'ushort',
	'using',
	'virtual',
	'void',
	'volatile',
	'while',
	'async',
	'await',
	'record',
	'init',
	'required',
	'file',
	'global',
	'nameof',
	'var',
	'dynamic',
	'partial',
	'yield',
	'from',
	'where',
	'select',
	'group',
	'orderby',
	'join',
	'let',
	'into',
	'equals',
	'by',
	'ascending',
	'descending'
])
const BASH_KEYWORDS = new Set<string>([
	'if',
	'then',
	'else',
	'elif',
	'fi',
	'case',
	'esac',
	'for',
	'while',
	'until',
	'do',
	'done',
	'in',
	'function',
	'select',
	'time',
	'coproc',
	'echo',
	'printf',
	'read',
	'cd',
	'pwd',
	'exit',
	'export',
	'unset',
	'alias',
	'unalias',
	'source',
	'exec',
	'eval',
	'test',
	'shift',
	'trap',
	'wait',
	'jobs',
	'kill',
	'bg',
	'fg',
	'history',
	'type',
	'ulimit',
	'umask',
	'set',
	'true',
	'false'
])
const CMD_KEYWORDS = new Set<string>([
	'echo',
	'set',
	'if',
	'else',
	'for',
	'in',
	'do',
	'goto',
	'call',
	'exit',
	'shift',
	'pause',
	'start',
	'title',
	'cls',
	'rem',
	'dir',
	'copy',
	'move',
	'del',
	'mkdir',
	'rmdir',
	'type',
	'ren',
	'tasklist',
	'taskkill',
	'ping',
	'ipconfig',
	'netstat',
	'shutdown'
])
const POWERSHELL_KEYWORDS = new Set<string>([
	'function',
	'filter',
	'param',
	'begin',
	'process',
	'end',
	'if',
	'else',
	'elseif',
	'switch',
	'foreach',
	'for',
	'while',
	'do',
	'until',
	'break',
	'continue',
	'return',
	'throw',
	'trap',
	'try',
	'catch',
	'finally',
	'$true',
	'$false',
	'$null',
	'Write-Host',
	'Write-Output',
	'Get-Item',
	'Set-Item',
	'Get-ChildItem',
	'Remove-Item',
	'Copy-Item',
	'Move-Item',
	'Test-Path',
	'Invoke-Command'
])
export const LANGUAGE_KEYWORDS: { [language: string]: Set<string> } = {
	css: CSS_KEYWORDS,
	html: HTML_KEYWORDS,
	javascript: JS_KEYWORDS,
	typescript: JS_KEYWORDS,
	js: JS_KEYWORDS,
	ts: JS_KEYWORDS,
	python: PYTHON_KEYWORDS,
	py: PYTHON_KEYWORDS,
	go: GO_KEYWORDS,
	golang: GO_KEYWORDS,
	cpp: CPP_KEYWORDS,
	'c++': CPP_KEYWORDS,
	rust: RUST_KEYWORDS,
	rs: RUST_KEYWORDS,
	c: C_KEYWORDS,
	h: C_KEYWORDS,
	csharp: CSHARP_KEYWORDS,
	cs: CSHARP_KEYWORDS,
	bash: BASH_KEYWORDS,
	sh: BASH_KEYWORDS,
	zsh: BASH_KEYWORDS,
	cmd: CMD_KEYWORDS,
	bat: CMD_KEYWORDS,
	powershell: POWERSHELL_KEYWORDS,
	ps1: POWERSHELL_KEYWORDS
}

const NO_KEYWORDS = new Set<string>()

/** Splits code into highlighted blocks for a rich response code submessage */
export const tokenizeCode = (code: string, language = 'javascript'): RichCodeBlock[] => {
	const keywords = LANGUAGE_KEYWORDS[language.toLowerCase()] || NO_KEYWORDS
	const blocks: RichCodeBlock[] = []
	LEXER_REGEX.lastIndex = 0
	let match: RegExpExecArray | null
	while ((match = LEXER_REGEX.exec(code)) !== null) {
		if (match[1]) {
			blocks.push({ highlightType: CodeHighlightType.COMMENT, codeContent: match[1] })
		} else if (match[2]) {
			blocks.push({ highlightType: CodeHighlightType.STRING, codeContent: match[2] })
		} else if (match[3]) {
			blocks.push({
				highlightType: keywords.has(match[3]) ? CodeHighlightType.KEYWORD : CodeHighlightType.METHOD,
				codeContent: match[3]
			})
		} else if (match[4]) {
			blocks.push({
				highlightType: keywords.has(match[4]) ? CodeHighlightType.KEYWORD : CodeHighlightType.DEFAULT,
				codeContent: match[4]
			})
		} else if (match[5]) {
			blocks.push({ highlightType: CodeHighlightType.NUMBER, codeContent: match[5] })
		} else if (match[6]) {
			blocks.push({ highlightType: CodeHighlightType.DEFAULT, codeContent: match[6] })
		}

		if (match[0].length === 0) {
			LEXER_REGEX.lastIndex++
		}
	}

	return blocks
}

type RichSubMessage = proto.IAIRichResponseSubMessage & { inlineEntities?: RichInlineEntity[] }

/** The unified response JSON WhatsApp renders alongside the submessages */
export const toUnified = (submessages: RichSubMessage[], uuid?: string) => ({
	response_id: uuid || randomUUID(),
	sections: submessages.map(submessage => {
		switch (submessage.messageType) {
			case RichSubMessageType.CODE: {
				const codeMetadata = submessage.codeMetadata
				return {
					view_model: {
						primitive: {
							language: codeMetadata?.codeLanguage,
							code_blocks: (codeMetadata?.codeBlocks || []).map(block => ({
								content: block.codeContent,
								type: CodeHighlightType[block.highlightType ?? CodeHighlightType.DEFAULT]
							})),
							__typename: 'GenAICodeUXPrimitive'
						},
						__typename: 'GenAISingleLayoutViewModel'
					}
				}
			}

			case RichSubMessageType.TABLE: {
				const tableMetadata = submessage.tableMetadata
				return {
					view_model: {
						primitive: {
							title: tableMetadata?.title,
							rows: (tableMetadata?.rows || []).map(row => ({
								is_header: row.isHeading,
								cells: row.items,
								markdown_cells: (row.items || []).map(item => ({ text: item }))
							})),
							__typename: 'GenAITableUXPrimitive'
						},
						__typename: 'GenAISingleLayoutViewModel'
					}
				}
			}

			case RichSubMessageType.TEXT:
				return {
					view_model: {
						primitive: {
							text: submessage.messageText,
							inline_entities: submessage.inlineEntities || [],
							__typename: 'GenAIMarkdownTextUXPrimitive'
						},
						__typename: 'GenAISingleLayoutViewModel'
					}
				}
			default:
				return {}
		}
	})
})

const buildSubmessage = (input: RichSubMessageInput): RichSubMessage => {
	if ('text' in input && !('latex' in input)) {
		return { messageType: RichSubMessageType.TEXT, messageText: input.text, inlineEntities: input.inlineEntities }
	}

	if ('code' in input) {
		return {
			messageType: RichSubMessageType.CODE,
			codeMetadata: {
				codeLanguage: input.language,
				codeBlocks: input.code.map(block => ({
					highlightType:
						block.highlightType as unknown as proto.AIRichResponseCodeMetadata.AIRichResponseCodeHighlightType,
					codeContent: block.codeContent
				}))
			}
		}
	}

	if ('table' in input) {
		return {
			messageType: RichSubMessageType.TABLE,
			tableMetadata: { title: input.title, rows: input.table }
		}
	}

	if ('items' in input) {
		return {
			messageType: RichSubMessageType.CONTENT_ITEMS,
			contentItemsMetadata: {
				itemsMetadata: input.items,
				contentType: proto.AIRichResponseContentItemsMetadata.ContentType.CAROUSEL
			}
		}
	}

	if ('inlineImage' in input) {
		return {
			messageType: RichSubMessageType.INLINE_IMAGE,
			imageMetadata: {
				imageUrl: { imagePreviewUrl: input.inlineImage },
				imageText: input.imageText,
				alignment: input.alignment,
				tapLinkUrl: input.tapLinkUrl
			}
		}
	}

	return {
		messageType: RichSubMessageType.LATEX,
		latexMetadata: { text: input.text, expressions: input.latex }
	}
}

/**
 * Builds a `richResponseMessage` from text, code, table and link parts.
 * The result is a plain message content; it carries no bot verification
 * metadata and no forwarded-from-bot marking.
 */
export const prepareRichResponseMessage = (content: RichResponseOptions): proto.IMessage => {
	const submessages: RichSubMessage[] = []
	if (content.submessages) {
		submessages.push(...content.submessages.map(buildSubmessage))
	} else {
		if (content.headerText) {
			submessages.push({ messageType: RichSubMessageType.TEXT, messageText: content.headerText })
		}

		if (content.contentText) {
			submessages.push({ messageType: RichSubMessageType.TEXT, messageText: content.contentText })
		}

		if (content.code) {
			const language = content.language || 'javascript'
			submessages.push({
				messageType: RichSubMessageType.CODE,
				codeMetadata: {
					codeLanguage: language,
					codeBlocks: tokenizeCode(content.code, language).map(block => ({
						highlightType:
							block.highlightType as unknown as proto.AIRichResponseCodeMetadata.AIRichResponseCodeHighlightType,
						codeContent: block.codeContent
					}))
				}
			})
		}

		if (content.items) {
			submessages.push(buildSubmessage({ items: content.items }))
		}

		if (content.inlineImage) {
			submessages.push(
				buildSubmessage({
					inlineImage: content.inlineImage,
					imageText: content.imageText,
					alignment: content.alignment,
					tapLinkUrl: content.tapLinkUrl
				})
			)
		}

		if (content.latex) {
			submessages.push(buildSubmessage({ latex: content.latex, text: content.latexText }))
		}

		content.links?.forEach((link, index) => {
			const prefix = 'SS_' + index
			const sources = link.sources?.map(source => ({
				source_type: 'THIRD_PARTY',
				...(source.displayName ? { source_display_name: source.displayName } : {}),
				...(source.subtitle ? { source_subtitle: source.subtitle } : {}),
				...(source.url || link.url ? { source_url: source.url || link.url } : {})
			}))
			submessages.push({
				messageType: RichSubMessageType.TEXT,
				messageText: link.text + ` {{${prefix}}}¹{{/${prefix}}} `,
				inlineEntities: [
					{
						key: prefix,
						metadata: {
							reference_id: index + 1,
							...(link.url ? { reference_url: link.url } : {}),
							...(link.title ? { reference_title: link.title } : {}),
							...(link.displayName ? { reference_display_name: link.displayName } : {}),
							sources: sources || [],
							__typename: 'GenAISearchCitationItem'
						}
					}
				]
			})
		})

		if (content.table) {
			submessages.push({
				messageType: RichSubMessageType.TABLE,
				tableMetadata: {
					title: content.title,
					rows: content.table.map((items, index) => ({
						isHeading: !content.noHeading && index === 0,
						items
					}))
				}
			})
		}

		if (content.footerText) {
			submessages.push({ messageType: RichSubMessageType.TEXT, messageText: content.footerText })
		}
	}

	const uuid = randomUUID()
	const unified = toUnified(submessages, uuid)
	const richResponseMessage = proto.AIRichResponseMessage.create({
		submessages: submessages.map(submessage => {
			const { inlineEntities, ...rest } = submessage
			void inlineEntities
			return rest
		}),
		messageType: proto.AIRichResponseMessageType.AI_RICH_RESPONSE_TYPE_STANDARD,
		unifiedResponse: { data: new TextEncoder().encode(JSON.stringify(unified)) }
	})

	return content.disclaimerText
		? {
				messageContextInfo: { botMetadata: { messageDisclaimerText: content.disclaimerText } },
				richResponseMessage
			}
		: { richResponseMessage }
}

/**
 * Wraps a rich response in `botForwardedMessage`, the shape WhatsApp uses for
 * bot answers. Only the disclaimer and response id are filled in; no
 * verification proof is invented.
 */
export const wrapToBotForwardedMessage = (
	richResponseMessage: proto.IAIRichResponseMessage,
	options?: { disclaimerText?: string; botResponseId?: string }
): proto.IMessage => ({
	messageContextInfo: {
		botMetadata: {
			...(options?.disclaimerText ? { messageDisclaimerText: options.disclaimerText } : {}),
			...(options?.botResponseId ? { botResponseId: options.botResponseId } : {})
		}
	},
	botForwardedMessage: { message: { richResponseMessage } }
})
