import P from 'pino'
import { proto } from 'protococktail'
import type { AnyMessageContent, MessageContentGenerationOptions } from '../../Types'
import { CodeHighlightType, RichSubMessageType } from '../../Types/RichType'
import { getBizBinaryNode } from '../../Utils/interactive-messages'
import { getMessageSecret } from '../../Utils/message-addon'
import {
	generateWAMessageContent,
	isViewOnceMessage,
	markViewOnce,
	normalizeMessageContent
} from '../../Utils/messages'
import { tokenizeCode } from '../../Utils/rich-message'
import { oggFile, opusHead } from '../TestUtils/audio'

const logger = P({ level: 'silent' })
const options = (jid?: string): MessageContentGenerationOptions => ({
	logger,
	jid,
	upload: async () => ({ mediaUrl: 'https://mmg.whatsapp.net/test', directPath: '/test' })
})

const generate = (content: AnyMessageContent, jid?: string) => generateWAMessageContent(content, options(jid))
const params = (json: string | null | undefined) => JSON.parse(json ?? '{}')
const webp = Buffer.from('RIFF\x1a\0\0\0WEBPVP8L\x0d\0\0\0\x2f\0\0\0\x10\x07\x10\x11\x11\x88\x88\xfe\x07\0', 'latin1')

describe('wrapper and flag content', () => {
	it('wraps spoiler content and marks the inner contextInfo', async () => {
		const msg = await generate({ text: 'secret', linkPreview: null, spoiler: true })

		expect(msg.spoilerMessage?.message?.extendedTextMessage).toMatchObject({
			text: 'secret',
			contextInfo: { isSpoiler: true }
		})
		expect(normalizeMessageContent(msg)?.extendedTextMessage?.text).toBe('secret')
	})

	it('builds viewOnceV2 and marks the inner image', async () => {
		const msg = await generate({ image: Buffer.from('image bytes'), viewOnceV2: true })

		expect(msg.viewOnceMessage).toBeFalsy()
		expect(msg.viewOnceMessageV2?.message?.imageMessage?.viewOnce).toBe(true)
		expect(isViewOnceMessage(msg)).toBe(true)
	})

	it('builds viewOnceV2Extension and marks the inner text', async () => {
		const msg = await generate({ text: 'once', linkPreview: null, viewOnceV2Extension: true })

		expect(msg.viewOnceMessageV2Extension?.message?.extendedTextMessage).toMatchObject({
			text: 'once',
			viewOnce: true
		})
		expect(isViewOnceMessage(msg)).toBe(true)
	})

	it('prefers viewOnce over viewOnceV2 when both are set', async () => {
		const msg = await generate({ text: 'once', linkPreview: null, viewOnce: true, viewOnceV2: true })

		expect(msg.viewOnceMessage?.message?.extendedTextMessage?.viewOnce).toBe(true)
		expect(msg.viewOnceMessageV2).toBeFalsy()
	})

	it('markViewOnce only sets the flag on content types that carry it', () => {
		const image: proto.IMessage = { imageMessage: { caption: 'x' } }
		expect(markViewOnce(image).imageMessage?.viewOnce).toBe(true)

		const sticker: proto.IMessage = { stickerMessage: { mimetype: 'image/webp' } }
		markViewOnce(sticker)
		expect(sticker.stickerMessage && 'viewOnce' in sticker.stickerMessage).toBe(false)

		const wrapped: proto.IMessage = { ephemeralMessage: { message: { videoMessage: {} } } }
		markViewOnce(wrapped)
		expect(wrapped.ephemeralMessage?.message?.videoMessage?.viewOnce).toBe(true)

		expect(isViewOnceMessage({ extendedTextMessage: { text: 'plain' } })).toBe(false)
		expect(isViewOnceMessage(undefined)).toBe(false)
	})

	it('finds a view once wrapper nested inside other wrappers', () => {
		expect(
			isViewOnceMessage({ ephemeralMessage: { message: { viewOnceMessageV2: { message: { imageMessage: {} } } } } })
		).toBe(true)
		expect(
			isViewOnceMessage({
				spoilerMessage: {
					message: { ephemeralMessage: { message: { viewOnceMessageV2Extension: { message: { videoMessage: {} } } } } }
				}
			})
		).toBe(true)
		expect(
			isViewOnceMessage({ ephemeralMessage: { message: { viewOnceMessage: { message: { imageMessage: {} } } } } })
		).toBe(true)
		// the inner flag still counts on its own, and a plain ephemeral wrapper does not
		expect(isViewOnceMessage({ ephemeralMessage: { message: { imageMessage: { viewOnce: true } } } })).toBe(true)
		expect(isViewOnceMessage({ ephemeralMessage: { message: { imageMessage: {} } } })).toBe(false)
	})

	it('keeps a configured poll or event secret on the outer envelope when wrapped', async () => {
		const messageSecret = Buffer.alloc(32, 7)
		const poll = { name: 'Lunch?', values: ['Rice', 'Noodles'], selectableCount: 2, messageSecret }

		const ephemeral = await generate({ poll, ephemeral: true })
		expect(ephemeral.messageContextInfo?.messageSecret).toEqual(messageSecret)
		expect(ephemeral.ephemeralMessage?.message?.messageContextInfo).toBeFalsy()
		expect(ephemeral.ephemeralMessage?.message?.pollCreationMessage?.name).toBe('Lunch?')
		expect(getMessageSecret(ephemeral)).toEqual(messageSecret)

		const spoiler = await generate({ poll, spoiler: true })
		expect(spoiler.messageContextInfo?.messageSecret).toEqual(messageSecret)
		expect(spoiler.spoilerMessage?.message?.messageContextInfo).toBeFalsy()
		expect(getMessageSecret(spoiler)).toEqual(messageSecret)

		const viewOnce = await generate({ poll, spoiler: true, ephemeral: true, viewOnceV2Extension: true })
		expect(viewOnce.messageContextInfo?.messageSecret).toEqual(messageSecret)
		expect(
			viewOnce.viewOnceMessageV2Extension?.message?.ephemeralMessage?.message?.spoilerMessage?.message
				?.pollCreationMessage?.name
		).toBe('Lunch?')
		expect(getMessageSecret(viewOnce)).toEqual(messageSecret)

		const eventSecret = Buffer.alloc(32, 9)
		const event = await generate({
			event: { name: 'Meet', startDate: new Date('2030-01-02T03:04:05.000Z'), messageSecret: eventSecret },
			ephemeral: true
		})
		expect(event.messageContextInfo?.messageSecret).toEqual(eventSecret)
		expect(event.ephemeralMessage?.message?.messageContextInfo).toBeFalsy()
		expect(event.ephemeralMessage?.message?.eventMessage?.name).toBe('Meet')
		expect(getMessageSecret(event)).toEqual(eventSecret)
	})

	it('keeps a configured poll or event secret inside the edited payload', async () => {
		const key = { remoteJid: '1@newsletter', fromMe: true, id: 'EDIT1' }
		const messageSecret = Buffer.alloc(32, 7)
		const poll = { name: 'Lunch?', values: ['Rice', 'Noodles'], selectableCount: 2, messageSecret }

		// a channel edit relays only editedMessage, so the secret has to be in there
		const edited = await generate({ poll, edit: key })
		const editedMessage = edited.protocolMessage?.editedMessage
		expect(editedMessage?.pollCreationMessage?.name).toBe('Lunch?')
		expect(editedMessage?.messageContextInfo?.messageSecret).toEqual(messageSecret)
		expect(getMessageSecret(editedMessage)).toEqual(messageSecret)

		// envelopes wrapped before the edit keep the secret on the edited payload too
		const wrapped = await generate({ poll, spoiler: true, ephemeral: true, edit: key })
		const wrappedEdited = wrapped.protocolMessage?.editedMessage
		expect(wrappedEdited?.ephemeralMessage?.message?.spoilerMessage?.message?.pollCreationMessage?.name).toBe('Lunch?')
		expect(wrappedEdited?.messageContextInfo?.messageSecret).toEqual(messageSecret)
		expect(getMessageSecret(wrappedEdited)).toEqual(messageSecret)

		const eventSecret = Buffer.alloc(32, 9)
		const event = await generate({
			event: { name: 'Meet', startDate: new Date('2030-01-02T03:04:05.000Z'), messageSecret: eventSecret },
			edit: key
		})
		expect(event.protocolMessage?.editedMessage?.eventMessage?.name).toBe('Meet')
		expect(event.protocolMessage?.editedMessage?.messageContextInfo?.messageSecret).toEqual(eventSecret)
		expect(getMessageSecret(event.protocolMessage?.editedMessage)).toEqual(eventSecret)
	})

	it('wraps ephemeral content without a disappearing timer', async () => {
		const msg = await generate({ text: 'temp', linkPreview: null, ephemeral: true })

		expect(msg.ephemeralMessage?.message?.extendedTextMessage?.text).toBe('temp')
		expect(normalizeMessageContent(msg)?.extendedTextMessage?.text).toBe('temp')
	})

	it('wraps a lottie sticker and flags the inner sticker', async () => {
		const msg = await generate({ sticker: webp, isLottie: true })

		expect(msg.lottieStickerMessage?.message?.stickerMessage?.isLottie).toBe(true)
		expect(normalizeMessageContent(msg)?.stickerMessage?.isLottie).toBe(true)
	})

	it('rejects isLottie on non-sticker content', async () => {
		const content = { text: 'not a sticker', linkPreview: null, isLottie: true } as unknown as AnyMessageContent
		await expect(generate(content)).rejects.toThrow('isLottie needs sticker content')
	})

	it('wraps an interactive message as a template', async () => {
		const msg = await generate({
			interactive: {
				body: 'Pick',
				nativeFlow: { buttons: [{ type: 'quick_reply', id: 'a', text: 'A' }] }
			},
			interactiveAsTemplate: true,
			templateId: 'template-1'
		})

		expect(msg.interactiveMessage).toBeFalsy()
		expect(msg.templateMessage?.templateId).toBe('template-1')
		expect(msg.templateMessage?.interactiveMessageTemplate?.body?.text).toBe('Pick')
	})

	it('rejects interactiveAsTemplate without interactive content', async () => {
		const content = {
			text: 'plain',
			linkPreview: null,
			interactiveAsTemplate: true
		} as unknown as AnyMessageContent
		await expect(generate(content)).rejects.toThrow('interactiveAsTemplate needs interactive content')
	})

	it('merges externalAdReply without inventing a url', async () => {
		const msg = await generate({
			text: 'ad',
			linkPreview: null,
			externalAdReply: { title: 'Title', body: 'Body', largeThumbnail: true, thumbnail: Buffer.from('thumb') }
		})

		const adReply = msg.extendedTextMessage?.contextInfo?.externalAdReply
		expect(adReply).toMatchObject({ title: 'Title', body: 'Body', renderLargerThumbnail: true })
		expect(adReply?.mediaUrl).toBeFalsy()
		expect(adReply?.sourceUrl).toBeFalsy()
		expect(adReply?.thumbnailUrl).toBeFalsy()
		expect(JSON.stringify(msg)).not.toMatch(/donat(e|ion)|https?:\/\//i)
	})

	it('uses the externalAdReply url for all three url fields when set', async () => {
		const msg = await generate({
			text: 'ad',
			linkPreview: null,
			externalAdReply: { title: 'Title', url: 'https://example.com/ad' }
		})

		expect(msg.extendedTextMessage?.contextInfo?.externalAdReply).toMatchObject({
			mediaUrl: 'https://example.com/ad',
			sourceUrl: 'https://example.com/ad',
			thumbnailUrl: 'https://example.com/ad'
		})
	})
	it('accepts a plain Uint8Array externalAdReply thumbnail', async () => {
		const thumbnail = new Uint8Array([1, 2, 3])
		const msg = await generate({
			text: 'ad',
			linkPreview: null,
			externalAdReply: { title: 'Title', thumbnail }
		})

		expect(Array.from(msg.extendedTextMessage?.contextInfo?.externalAdReply?.thumbnail ?? [])).toEqual([1, 2, 3])

		await expect(
			generate({
				text: 'ad',
				linkPreview: null,
				externalAdReply: { title: 'Title', thumbnail: 'thumb' as unknown as Uint8Array }
			})
		).rejects.toThrow('externalAdReply.thumbnail must be a Buffer or Uint8Array')
	})
})

describe('rich response content', () => {
	it('tokenizes code into highlight blocks that reassemble the source', () => {
		const code = 'const total = add("x", 42) // sum'
		const blocks = tokenizeCode(code, 'javascript')

		expect(blocks.map(block => block.codeContent).join('')).toBe(code)
		expect(blocks).toContainEqual({ highlightType: CodeHighlightType.KEYWORD, codeContent: 'const' })
		expect(blocks).toContainEqual({ highlightType: CodeHighlightType.METHOD, codeContent: 'add' })
		expect(blocks).toContainEqual({ highlightType: CodeHighlightType.STRING, codeContent: '"x"' })
		expect(blocks).toContainEqual({ highlightType: CodeHighlightType.NUMBER, codeContent: '42' })
		expect(blocks).toContainEqual({ highlightType: CodeHighlightType.COMMENT, codeContent: '// sum' })
	})

	it('tokenizes terminated strings exactly as before, escapes included', () => {
		const code = 'const a = "x\\"y" + \'it\\\'s\' + `tpl ${a}` + "" + "done"'
		const blocks = tokenizeCode(code, 'javascript')

		expect(blocks.map(block => block.codeContent).join('')).toBe(code)
		expect(
			blocks.filter(block => block.highlightType === CodeHighlightType.STRING).map(block => block.codeContent)
		).toEqual(['"x\\"y"', "'it\\'s'", '`tpl ${a}`', '""', '"done"'])

		const adjacent = tokenizeCode('"a" + "b"', 'javascript')
		expect(
			adjacent.filter(block => block.highlightType === CodeHighlightType.STRING).map(block => block.codeContent)
		).toEqual(['"a"', '"b"'])
	})

	it('takes an unterminated string as one block instead of rescanning it', () => {
		// an opening quote followed by escaped quotes that never close the string
		const code = '"' + '\\"'.repeat(5000)
		expect(tokenizeCode(code, 'javascript')).toEqual([{ highlightType: CodeHighlightType.STRING, codeContent: code }])

		const single = "'" + "\\'".repeat(500)
		expect(tokenizeCode(single, 'javascript')).toEqual([
			{ highlightType: CodeHighlightType.STRING, codeContent: single }
		])

		const backtick = '`open ' + 'x'.repeat(500)
		expect(tokenizeCode(backtick, 'javascript')).toEqual([
			{ highlightType: CodeHighlightType.STRING, codeContent: backtick }
		])

		// a real closing quote after escaped quotes still terminates the string
		const closed = 'const a = "x\\"y" + b'
		const blocks = tokenizeCode(closed, 'javascript')
		expect(blocks.map(block => block.codeContent).join('')).toBe(closed)
		expect(
			blocks.filter(block => block.highlightType === CodeHighlightType.STRING).map(block => block.codeContent)
		).toEqual(['"x\\"y"'])
	})

	it('keeps hex, binary, octal and exponent numbers as number blocks', () => {
		const code = 'const a = 0xff + 0b101 + 0o17 + 1e3 + 1.5e-3 + 42 + 3.14'
		const blocks = tokenizeCode(code, 'javascript')

		expect(blocks.map(block => block.codeContent).join('')).toBe(code)
		expect(
			blocks.filter(block => block.highlightType === CodeHighlightType.NUMBER).map(block => block.codeContent)
		).toEqual(['0xff', '0b101', '0o17', '1e3', '1.5e-3', '42', '3.14'])
	})

	it('preserves source the lexer cannot classify', () => {
		const code = 'const x = 42abc + 1_000'
		const blocks = tokenizeCode(code, 'javascript')

		expect(blocks.map(block => block.codeContent).join('')).toBe(code)
	})

	it('only treats # as a comment in languages that use it', () => {
		expect(tokenizeCode('# note\nx = 1', 'python')).toContainEqual({
			highlightType: CodeHighlightType.COMMENT,
			codeContent: '# note'
		})
		expect(tokenizeCode('# note\necho hi', 'bash')).toContainEqual({
			highlightType: CodeHighlightType.COMMENT,
			codeContent: '# note'
		})

		for (const [code, language] of [
			['#fff { color: red }', 'css'],
			['class A { #count = 1 }', 'javascript'],
			['#[derive(Debug)]\nstruct A;', 'rust']
		] as const) {
			const blocks = tokenizeCode(code, language)
			expect(blocks.map(block => block.codeContent).join('')).toBe(code)
			expect(blocks.some(block => block.highlightType === CodeHighlightType.COMMENT)).toBe(false)
		}
	})

	it('falls back to no keywords for inherited language names', () => {
		for (const language of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
			const blocks = tokenizeCode('const x = 1', language)
			expect(blocks.map(block => block.codeContent).join('')).toBe('const x = 1')
			expect(blocks.find(block => block.codeContent === 'const')?.highlightType).toBe(CodeHighlightType.DEFAULT)
		}

		expect(tokenizeCode('x', 'constructor')).toEqual([{ highlightType: CodeHighlightType.DEFAULT, codeContent: 'x' }])
	})

	it('builds a rich response with code, table and a link without a url', async () => {
		const msg = await generate({
			richResponse: {
				contentText: 'Answer',
				code: 'const x = 1',
				language: 'javascript',
				table: [
					['Name', 'Value'],
					['x', '1']
				],
				links: [{ text: 'Source', title: 'Docs' }]
			}
		})

		const rich = msg.richResponseMessage
		expect(rich?.submessages?.map(sub => sub.messageType)).toEqual([
			RichSubMessageType.TEXT,
			RichSubMessageType.CODE,
			RichSubMessageType.TEXT,
			RichSubMessageType.TABLE
		])
		expect(rich?.submessages?.[1]?.codeMetadata?.codeLanguage).toBe('javascript')
		expect(rich?.submessages?.[3]?.tableMetadata?.rows?.[0]).toMatchObject({
			isHeading: true,
			items: ['Name', 'Value']
		})

		const unified = JSON.parse(new TextDecoder().decode(rich?.unifiedResponse?.data ?? new Uint8Array()))
		expect(unified.sections).toHaveLength(4)
		expect(JSON.stringify(unified)).not.toMatch(/donat(e|ion)|https?:\/\//i)
		expect(JSON.stringify(msg)).not.toMatch(/donat(e|ion)|https?:\/\//i)
	})
})

describe('keep, poll and payment content', () => {
	const key = { remoteJid: '123@g.us', fromMe: false, id: 'ABC123', participant: '456@s.whatsapp.net' }

	it('builds a keepInChatMessage', async () => {
		const msg = await generate({ keep: key, type: proto.KeepType.KEEP_FOR_ALL })

		expect(msg.keepInChatMessage?.key).toMatchObject(key)
		expect(msg.keepInChatMessage?.keepType).toBe(proto.KeepType.KEEP_FOR_ALL)
		expect(typeof msg.keepInChatMessage?.timestampMs).toBe('number')
	})

	it('builds a poll result snapshot and its quiz variant', async () => {
		const msg = await generate({
			pollResult: {
				name: 'Lunch?',
				votes: [
					{ name: 'Rice', voteCount: 3 },
					{ name: 'Noodles', voteCount: 1 }
				]
			}
		})
		expect(msg.pollResultSnapshotMessage).toMatchObject({
			name: 'Lunch?',
			pollType: proto.Message.PollType.POLL,
			pollVotes: [
				{ optionName: 'Rice', optionVoteCount: 3 },
				{ optionName: 'Noodles', optionVoteCount: 1 }
			]
		})

		const quiz = await generate({ pollResult: { name: 'Quiz', votes: [{ name: 'Yes', voteCount: 2 }], quiz: true } })
		expect(quiz.pollResultSnapshotMessage).toBeFalsy()
		expect(quiz.pollResultSnapshotMessageV3).toMatchObject({ name: 'Quiz', pollType: proto.Message.PollType.QUIZ })
	})

	it('passes a poll update vote through untouched', async () => {
		const vote = { encPayload: Buffer.from('cipher'), encIv: Buffer.from('iv-123456789') }
		const msg = await generate({ pollUpdate: { key, vote } })

		expect(msg.pollUpdateMessage?.pollCreationMessageKey).toMatchObject(key)
		expect(Buffer.from(msg.pollUpdateMessage?.vote?.encPayload ?? []).toString()).toBe('cipher')
		expect(typeof msg.pollUpdateMessage?.senderTimestampMs).toBe('number')
		expect(msg.messageContextInfo?.messageSecret).toBeFalsy()
	})

	it('builds a payment invite with the caller expiry', async () => {
		const expiry = new Date('2030-01-02T03:04:05.000Z')
		const msg = await generate({
			paymentInvite: { serviceType: proto.Message.PaymentInviteMessage.ServiceType.PIX, expiry }
		})

		expect(msg.paymentInviteMessage).toMatchObject({
			serviceType: proto.Message.PaymentInviteMessage.ServiceType.PIX,
			expiryTimestamp: expiry.getTime()
		})
	})

	it('builds an order from explicit fields only', async () => {
		const msg = await generate({
			order: {
				text: 'Two shirts',
				thumbnail: Buffer.from('thumb'),
				title: 'Order 7',
				itemCount: 2,
				totalAmount1000: 150000,
				currencyCode: 'USD',
				token: 'order-token',
				sellerJid: '789@s.whatsapp.net'
			}
		})

		expect(msg.orderMessage).toMatchObject({
			message: 'Two shirts',
			orderTitle: 'Order 7',
			itemCount: 2,
			totalAmount1000: 150000,
			totalCurrencyCode: 'USD',
			token: 'order-token',
			sellerJid: '789@s.whatsapp.net'
		})
		expect(JSON.stringify(msg)).not.toMatch(/donat(e|ion)|https?:\/\//i)
	})

	it('builds an invoice from an image and from a document', async () => {
		const image = await generate({ invoice: { note: 'Due Friday', image: Buffer.from('image bytes') } })
		expect(image.invoiceMessage).toMatchObject({
			note: 'Due Friday',
			attachmentType: proto.Message.InvoiceMessage.AttachmentType.IMAGE,
			attachmentDirectPath: '/test'
		})

		const document = await generate({ invoice: { note: 'Due Friday', document: Buffer.from('pdf bytes') } })
		expect(document.invoiceMessage).toMatchObject({
			note: 'Due Friday',
			attachmentType: proto.Message.InvoiceMessage.AttachmentType.PDF,
			attachmentMimetype: 'application/pdf',
			attachmentDirectPath: '/test'
		})
	})

	it('builds a payment request from explicit fields', async () => {
		const expiry = new Date('2030-02-03T04:05:06.000Z')
		const msg = await generate({
			requestPayment: {
				from: '456@s.whatsapp.net',
				amount1000: 25000,
				currencyCode: 'USD',
				note: 'For lunch',
				expiry
			}
		})

		expect(msg.requestPaymentMessage).toMatchObject({
			currencyCodeIso4217: 'USD',
			amount1000: 25000,
			requestFrom: '456@s.whatsapp.net',
			expiryTimestamp: expiry.getTime(),
			amount: { currencyCode: 'USD', offset: 1000, value: 25000 }
		})
		expect(msg.requestPaymentMessage?.noteMessage?.extendedTextMessage?.text).toBe('For lunch')
	})

	it('builds a quiz poll for a channel with end date and voter options', async () => {
		const endDate = new Date('2030-03-04T05:06:07.000Z')
		const msg = await generate(
			{
				poll: {
					name: 'Capital?',
					values: ['Jakarta', 'Bandung'],
					quiz: { correctAnswer: 'Jakarta' },
					endDate,
					hideVoter: true,
					canAddOption: true
				}
			},
			'120363000000000000@newsletter'
		)

		expect(msg.pollCreationMessage).toBeFalsy()
		expect(msg.pollCreationMessageV5).toMatchObject({
			name: 'Capital?',
			selectableOptionsCount: 1,
			pollType: proto.Message.PollType.QUIZ,
			correctAnswer: { optionName: 'Jakarta' },
			endTime: endDate.getTime(),
			hideParticipantName: true,
			allowAddOption: true
		})
	})

	it('rejects a quiz poll outside a channel and a wrong correct answer', async () => {
		await expect(
			generate({ poll: { name: 'Q', values: ['A', 'B'], quiz: { correctAnswer: 'A' } } }, '123@g.us')
		).rejects.toThrow('Quiz polls can only be sent to a channel')
		await expect(
			generate(
				{ poll: { name: 'Q', values: ['A', 'B'], quiz: { correctAnswer: 'C' } } },
				'120363000000000000@newsletter'
			)
		).rejects.toThrow('The quiz correct answer must be one of the poll values')
	})
})

describe('extended interactive content', () => {
	it('adds an uppercased icon and webview flag to button params', async () => {
		const msg = await generate({
			interactive: {
				body: 'Open',
				nativeFlow: {
					buttons: [
						{
							type: 'cta_url',
							text: 'Site',
							url: 'https://example.com',
							icon: 'link',
							webviewInteraction: true
						},
						{ type: 'quick_reply', id: 'ok', text: 'OK', icon: 'check' }
					]
				}
			}
		})

		const buttons = msg.interactiveMessage!.nativeFlowMessage!.buttons!
		expect(params(buttons[0]!.buttonParamsJson)).toEqual({
			display_text: 'Site',
			url: 'https://example.com',
			webview_interaction: true,
			icon: 'LINK'
		})
		expect(params(buttons[1]!.buttonParamsJson)).toEqual({ display_text: 'OK', id: 'ok', icon: 'CHECK' })
	})

	it('builds offer and bottom sheet params without inventing an offer url', async () => {
		const msg = await generate({
			interactive: {
				body: 'Sale',
				nativeFlow: {
					buttons: [{ type: 'quick_reply', id: 'buy', text: 'Buy' }],
					offer: { text: '10% off', code: 'SAVE10', expiration: 1893456000 },
					bottomSheet: { buttonTitle: 'More options', listTitle: 'Options' }
				}
			}
		})

		const messageParams = params(msg.interactiveMessage!.nativeFlowMessage!.messageParamsJson)
		expect(messageParams).toEqual({
			limited_time_offer: { text: '10% off', copy_code: 'SAVE10', expiration_time: 1893456000 },
			bottom_sheet: {
				in_thread_buttons_limit: 1,
				divider_indices: [0],
				list_title: 'Options',
				button_title: 'More options'
			}
		})
		expect(JSON.stringify(messageParams)).not.toMatch(/donat(e|ion)|https?:\/\//i)
	})

	it('rejects offer or bottomSheet combined with raw messageParamsJson', async () => {
		await expect(
			generate({
				interactive: {
					body: 'Sale',
					nativeFlow: {
						buttons: [{ type: 'quick_reply', id: 'buy', text: 'Buy' }],
						offer: { text: '10% off' },
						messageParamsJson: '{}'
					}
				}
			})
		).rejects.toThrow('Set either offer/bottomSheet or messageParamsJson, not both')
	})

	it('builds a collection message', async () => {
		const msg = await generate({
			interactive: { body: 'Catalog', collection: { bizJid: '789@s.whatsapp.net', id: 'collection-1' } }
		})

		expect(msg.interactiveMessage?.collectionMessage).toMatchObject({
			bizJid: '789@s.whatsapp.net',
			id: 'collection-1',
			messageVersion: 1
		})
		expect(msg.interactiveMessage?.nativeFlowMessage).toBeFalsy()
	})

	it('builds a shop storefront message', async () => {
		const msg = await generate({
			interactive: {
				body: 'Shop',
				shop: { surface: proto.Message.InteractiveMessage.ShopMessage.Surface.WA, id: 'shop-1' }
			}
		})

		expect(msg.interactiveMessage?.shopStorefrontMessage).toMatchObject({
			surface: proto.Message.InteractiveMessage.ShopMessage.Surface.WA,
			id: 'shop-1',
			messageVersion: 1
		})
	})

	it('builds an audio footer and rejects it with a text footer', async () => {
		const audio = oggFile(opusHead(0), 48000)
		const msg = await generate({
			interactive: {
				body: 'Listen',
				footerAudio: audio,
				nativeFlow: { buttons: [{ type: 'quick_reply', id: 'ok', text: 'OK' }] }
			}
		})

		expect(msg.interactiveMessage?.footer?.hasMediaAttachment).toBe(true)
		expect(msg.interactiveMessage?.footer?.audioMessage?.directPath).toBe('/test')
		expect(msg.interactiveMessage?.footer?.text).toBeFalsy()

		await expect(
			generate({
				interactive: {
					body: 'Listen',
					footer: 'text footer',
					footerAudio: audio,
					nativeFlow: { buttons: [{ type: 'quick_reply', id: 'ok', text: 'OK' }] }
				}
			})
		).rejects.toThrow('Set either interactive.footer or interactive.footerAudio, not both')
	})

	it('rejects an empty text footer together with footerAudio, top level and on a card', async () => {
		const audio = oggFile(opusHead(0), 48000)
		const buttons = [{ type: 'quick_reply', id: 'ok', text: 'OK' }] as const

		await expect(
			generate({
				interactive: { body: 'Listen', footer: '', footerAudio: audio, nativeFlow: { buttons: [...buttons] } }
			})
		).rejects.toThrow('Set either interactive.footer or interactive.footerAudio, not both')

		await expect(
			generate({
				interactive: {
					carousel: {
						cards: [{ header: { image: Buffer.from('a') }, footer: '', footerAudio: audio, buttons: [...buttons] }]
					}
				}
			})
		).rejects.toThrow('Set either card.footer or card.footerAudio, not both')

		// an audio-only card footer still prepares and attaches its audio
		const msg = await generate({
			interactive: {
				carousel: {
					cards: [{ header: { image: Buffer.from('a') }, footerAudio: audio, buttons: [...buttons] }]
				}
			}
		})
		const card = msg.interactiveMessage?.carouselMessage?.cards?.[0]
		expect(card?.footer?.hasMediaAttachment).toBe(true)
		expect(card?.footer?.audioMessage?.directPath).toBe('/test')
		expect(card?.footer?.text).toBeFalsy()

		// an empty text footer on its own stays a text footer
		const empty = await generate({
			interactive: { body: 'Listen', footer: '', nativeFlow: { buttons: [...buttons] } }
		})
		expect(empty.interactiveMessage?.footer).toEqual({ text: '' })
	})

	it('builds a product header from explicit product fields', async () => {
		const msg = await generate({
			interactive: {
				body: 'Featured',
				header: {
					businessOwnerJid: '789@s.whatsapp.net',
					product: {
						productImage: Buffer.from('image bytes'),
						productId: 'product-1',
						title: 'Shirt',
						currencyCode: 'USD',
						priceAmount1000: 20000
					}
				},
				nativeFlow: { buttons: [{ type: 'quick_reply', id: 'buy', text: 'Buy' }] }
			}
		})

		const header = msg.interactiveMessage?.header
		expect(header?.hasMediaAttachment).toBe(true)
		expect(header?.productMessage?.businessOwnerJid).toBe('789@s.whatsapp.net')
		expect(header?.productMessage?.product).toMatchObject({
			productId: 'product-1',
			title: 'Shirt',
			currencyCode: 'USD',
			priceAmount1000: 20000
		})
		expect(header?.productMessage?.product?.productImage?.directPath).toBe('/test')
	})

	it('builds a single_select reply button next to a plain reply button', async () => {
		const msg = await generate({
			replyButtons: {
				body: 'Menu',
				buttons: [
					{
						type: 'single_select',
						text: 'Open menu',
						sections: [{ title: 'Drinks', rows: [{ id: 'tea', title: 'Tea', description: 'Hot' }] }]
					},
					{ id: 'cancel', text: 'Cancel' }
				]
			}
		})

		expect(msg.buttonsMessage).toBeFalsy()
		const buttons = msg.interactiveMessage!.nativeFlowMessage!.buttons!
		expect(buttons[0]).toMatchObject({ name: 'single_select' })
		expect(params(buttons[0]!.buttonParamsJson)).toEqual({
			title: 'Open menu',
			sections: [{ title: 'Drinks', rows: [{ header: '', title: 'Tea', description: 'Hot', id: 'tea' }] }]
		})
		expect(buttons[1]).toMatchObject({ name: 'quick_reply' })
		expect(params(buttons[1]!.buttonParamsJson)).toEqual({ display_text: 'Cancel', id: 'cancel' })
	})
})

describe('regression: content without the new options', () => {
	it('builds plain text exactly as before', async () => {
		const msg = await generate({ text: 'hello', linkPreview: null })

		expect(msg.messageContextInfo?.messageSecret).toHaveLength(32)
		const { messageContextInfo, ...rest } = msg
		void messageContextInfo
		expect(rest).toEqual({ extendedTextMessage: { text: 'hello' } })
	})

	it('builds a plain poll exactly as before', async () => {
		const messageSecret = Buffer.alloc(32, 7)
		const msg = await generate({
			poll: { name: 'Lunch?', values: ['Rice', 'Noodles'], selectableCount: 2, messageSecret }
		})

		expect(msg).toEqual({
			messageContextInfo: { messageSecret },
			pollCreationMessage: {
				name: 'Lunch?',
				selectableOptionsCount: 2,
				options: [{ optionName: 'Rice' }, { optionName: 'Noodles' }]
			}
		})
	})

	it('builds a plain interactive message exactly as before', async () => {
		const msg = await generate({
			interactive: {
				body: 'Pick a size',
				footer: 'Shop',
				header: { title: 'Sizes' },
				nativeFlow: {
					buttons: [
						{ type: 'quick_reply', id: 'size_s', text: 'Small' },
						{ type: 'quick_reply', id: 'size_l', text: 'Large' }
					]
				}
			}
		})

		expect(msg.messageContextInfo?.messageSecret).toHaveLength(32)
		const { messageContextInfo, ...rest } = msg
		void messageContextInfo
		expect(rest).toEqual({
			interactiveMessage: {
				header: { title: 'Sizes', hasMediaAttachment: false },
				body: { text: 'Pick a size' },
				footer: { text: 'Shop' },
				nativeFlowMessage: {
					buttons: [
						{ name: 'quick_reply', buttonParamsJson: '{"display_text":"Small","id":"size_s"}' },
						{ name: 'quick_reply', buttonParamsJson: '{"display_text":"Large","id":"size_l"}' }
					],
					messageVersion: 1
				}
			}
		})
	})

	describe('wrapper combinations', () => {
		it('combines spoiler with interactiveAsTemplate and keeps the biz node', async () => {
			const msg = await generate({
				interactive: {
					body: 'Pick',
					nativeFlow: { buttons: [{ type: 'quick_reply', id: 'a', text: 'A' }] }
				},
				spoiler: true,
				interactiveAsTemplate: true
			})
			expect(msg.spoilerMessage?.message?.templateMessage?.interactiveMessageTemplate).toBeTruthy()
			expect(getBizBinaryNode(msg)).toBeTruthy()
		})

		it('combines isLottie with spoiler and ephemeral', async () => {
			const msg = await generate({ sticker: webp, isLottie: true, spoiler: true, ephemeral: true })
			expect(
				msg.ephemeralMessage?.message?.spoilerMessage?.message?.lottieStickerMessage?.message?.stickerMessage?.isLottie
			).toBe(true)
		})

		it('rejects contextInfo on content whose proto has no contextInfo field', async () => {
			await expect(
				generate({
					keep: { remoteJid: '123@g.us', fromMe: false, id: 'ABC123' },
					type: proto.KeepType.KEEP_FOR_ALL,
					contextInfo: { stanzaId: 'x' }
				})
			).rejects.toThrow('cannot carry contextInfo')
		})
	})
})
