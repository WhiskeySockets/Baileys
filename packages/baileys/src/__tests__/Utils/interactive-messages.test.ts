import { jest } from '@jest/globals'
import P from 'pino'
import { proto } from '../../../WAProto/index.js'
import type { AnyMessageContent, MessageContentGenerationOptions, WAMessage } from '../../Types'
import { getBizNodeForMessage, getInteractiveResponse, getNativeFlowName } from '../../Utils/interactive-messages'
import { generateWAMessageContent, getContentType } from '../../Utils/messages'

const logger = P({ level: 'silent' })
const options: MessageContentGenerationOptions = {
	logger,
	upload: async () => ({ mediaUrl: 'https://mmg.whatsapp.net/test', directPath: '/test' })
}

const generate = (content: AnyMessageContent) => generateWAMessageContent(content, options)
const params = (json: string | null | undefined) => JSON.parse(json ?? '{}')

describe('interactive message generation', () => {
	it('builds a native flow interactive message with messageVersion 1', async () => {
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

		expect(getContentType(msg)).toBe('interactiveMessage')
		const im = msg.interactiveMessage!
		expect(im.body?.text).toBe('Pick a size')
		expect(im.footer?.text).toBe('Shop')
		expect(im.header).toMatchObject({ title: 'Sizes', hasMediaAttachment: false })
		expect(im.nativeFlowMessage?.messageVersion).toBe(1)
		expect(im.nativeFlowMessage?.buttons?.map(b => b.name)).toEqual(['quick_reply', 'quick_reply'])
		expect(params(im.nativeFlowMessage?.buttons?.[0]?.buttonParamsJson)).toEqual({
			display_text: 'Small',
			id: 'size_s'
		})
	})

	it('builds call-to-action button params with the names WA Web reads', async () => {
		const msg = await generate({
			interactive: {
				body: 'Contact us',
				nativeFlow: {
					buttons: [
						{ type: 'cta_url', text: 'Site', url: 'https://example.com' },
						{ type: 'cta_call', text: 'Call', phoneNumber: '+15550100' },
						{ type: 'cta_copy', text: 'Copy', code: 'SAVE10' }
					]
				}
			}
		})

		const buttons = msg.interactiveMessage!.nativeFlowMessage!.buttons!
		expect(buttons.map(b => b.name)).toEqual(['cta_url', 'cta_call', 'cta_copy'])
		expect(params(buttons[0]!.buttonParamsJson)).toEqual({ display_text: 'Site', url: 'https://example.com' })
		expect(params(buttons[1]!.buttonParamsJson)).toEqual({ display_text: 'Call', phone_number: '+15550100' })
		expect(params(buttons[2]!.buttonParamsJson)).toEqual({ display_text: 'Copy', copy_code: 'SAVE10' })
	})

	it('builds single_select and raw native flow buttons', async () => {
		const msg = await generate({
			interactive: {
				body: 'Menu',
				nativeFlow: {
					buttons: [
						{
							type: 'single_select',
							title: 'Open menu',
							sections: [{ title: 'Drinks', highlightLabel: 'New', rows: [{ id: 'tea', title: 'Tea' }] }]
						},
						{ name: 'review_and_pay', params: { currency: 'BRL' } }
					]
				}
			}
		})

		const buttons = msg.interactiveMessage!.nativeFlowMessage!.buttons!
		expect(params(buttons[0]!.buttonParamsJson)).toEqual({
			title: 'Open menu',
			sections: [
				{ title: 'Drinks', highlight_label: 'New', rows: [{ header: '', title: 'Tea', description: '', id: 'tea' }] }
			]
		})
		expect(buttons[1]).toEqual({ name: 'review_and_pay', buttonParamsJson: '{"currency":"BRL"}' })
	})

	it('uploads header media and marks hasMediaAttachment', async () => {
		const msg = await generate({
			interactive: {
				body: 'Look',
				header: { image: Buffer.from('image bytes') },
				nativeFlow: { buttons: [{ type: 'cta_url', text: 'Open', url: 'https://example.com' }] }
			}
		})

		const header = msg.interactiveMessage!.header!
		expect(header.hasMediaAttachment).toBe(true)
		expect(header.imageMessage?.directPath).toBe('/test')
	})

	it('builds a carousel with version 1 and a media header per card', async () => {
		const msg = await generate({
			interactive: {
				body: 'Our picks',
				carousel: {
					cards: [
						{
							header: { image: Buffer.from('a') },
							body: 'Card A',
							buttons: [{ type: 'quick_reply', id: 'a', text: 'Pick A' }]
						},
						{
							header: { video: Buffer.from('b') },
							body: 'Card B',
							buttons: [{ type: 'quick_reply', id: 'b', text: 'Pick B' }]
						}
					]
				}
			}
		})

		const carousel = msg.interactiveMessage!.carouselMessage!
		expect(carousel.messageVersion).toBe(1)
		expect(carousel.cards).toHaveLength(2)
		expect(carousel.cards![0]!.header).toMatchObject({ hasMediaAttachment: true })
		expect(carousel.cards![0]!.header?.imageMessage).toBeTruthy()
		expect(carousel.cards![1]!.header?.videoMessage).toBeTruthy()
		expect(carousel.cards![1]!.nativeFlowMessage?.messageVersion).toBe(1)
	})

	it('rejects carousel cards without media and interactive messages without a payload', async () => {
		await expect(
			generate({
				interactive: {
					carousel: { cards: [{ header: { title: 'x' }, buttons: [{ type: 'quick_reply', id: 'x', text: 'x' }] }] }
				}
			})
		).rejects.toThrow('image, video or product header')
		await expect(generate({ interactive: { body: 'x' } })).rejects.toThrow('exactly one')
	})

	it('builds a buttons message with a known headerType', async () => {
		const plain = await generate({
			replyButtons: { body: 'Continue?', footer: 'f', buttons: [{ id: 'yes', text: 'Yes' }] }
		})
		expect(plain.buttonsMessage).toMatchObject({
			contentText: 'Continue?',
			footerText: 'f',
			headerType: proto.Message.ButtonsMessage.HeaderType.EMPTY,
			buttons: [
				{
					buttonId: 'yes',
					buttonText: { displayText: 'Yes' },
					type: proto.Message.ButtonsMessage.Button.Type.RESPONSE
				}
			]
		})

		const titled = await generate({
			replyButtons: { body: 'b', header: { title: 'T' }, buttons: [{ id: 'a', text: 'A' }] }
		})
		expect(titled.buttonsMessage).toMatchObject({ text: 'T', headerType: proto.Message.ButtonsMessage.HeaderType.TEXT })

		const image = await generate({
			replyButtons: { body: 'caption', header: { image: Buffer.from('i') }, buttons: [{ id: 'a', text: 'A' }] }
		})
		expect(image.buttonsMessage?.headerType).toBe(proto.Message.ButtonsMessage.HeaderType.IMAGE)
		expect(image.buttonsMessage?.imageMessage?.directPath).toBe('/test')
	})

	it('builds a single-select list', async () => {
		const msg = await generate({
			list: {
				body: 'Choose',
				buttonText: 'Open',
				title: 'Menu',
				footer: 'f',
				sections: [{ title: 'S', rows: [{ id: 'r1', title: 'Row 1', description: 'd' }] }]
			}
		})
		expect(msg.listMessage).toMatchObject({
			title: 'Menu',
			description: 'Choose',
			buttonText: 'Open',
			footerText: 'f',
			listType: proto.Message.ListMessage.ListType.SINGLE_SELECT,
			sections: [{ title: 'S', rows: [{ rowId: 'r1', title: 'Row 1', description: 'd' }] }]
		})
		await expect(generate({ list: { body: 'x', buttonText: 'x', sections: [{ rows: [] }] } })).rejects.toThrow()
	})

	it('builds a hydrated template in both template fields', async () => {
		const msg = await generate({
			template: {
				body: 'Hello',
				footer: 'f',
				header: { title: 'T' },
				buttons: [
					{ type: 'quick_reply', id: 'q', text: 'Q' },
					{ type: 'url', text: 'U', url: 'https://example.com' },
					{ type: 'call', text: 'C', phoneNumber: '+15550100' }
				]
			}
		})
		const template = msg.templateMessage!
		expect(template.hydratedTemplate).toEqual(template.hydratedFourRowTemplate)
		expect(template.hydratedTemplate).toMatchObject({
			hydratedContentText: 'Hello',
			hydratedFooterText: 'f',
			hydratedTitleText: 'T',
			hydratedButtons: [
				{ index: 0, quickReplyButton: { displayText: 'Q', id: 'q' } },
				{ index: 1, urlButton: { displayText: 'U', url: 'https://example.com' } },
				{ index: 2, callButton: { displayText: 'C', phoneNumber: '+15550100' } }
			]
		})
	})

	it('builds a native flow response and a carousel template reply', async () => {
		const response = await generate({
			nativeFlowResponse: { name: 'galaxy_message', params: { flow_token: 't' }, body: 'Sent' }
		})
		expect(response.interactiveResponseMessage).toMatchObject({
			body: { text: 'Sent' },
			nativeFlowResponseMessage: { name: 'galaxy_message', paramsJson: '{"flow_token":"t"}', version: 1 }
		})

		const reply = await generate({
			buttonReply: { id: 'a', displayText: 'Pick A', index: 0, carouselCardIndex: 1 },
			type: 'template'
		})
		expect(reply.templateButtonReplyMessage).toMatchObject({
			selectedId: 'a',
			selectedDisplayText: 'Pick A',
			selectedIndex: 0,
			selectedCarouselCardIndex: 1
		})
	})

	it('applies contextInfo and mentions to interactive content', async () => {
		const msg = await generate({
			interactive: { body: 'hi', nativeFlow: { buttons: [{ type: 'quick_reply', id: 'a', text: 'A' }] } },
			mentions: ['1@s.whatsapp.net'],
			contextInfo: { isForwarded: true }
		})
		expect(msg.interactiveMessage?.contextInfo).toMatchObject({
			mentionedJid: ['1@s.whatsapp.net'],
			isForwarded: true
		})
	})
})

describe('getNativeFlowName', () => {
	const withButtons = (...names: string[]): proto.IMessage => ({
		interactiveMessage: { nativeFlowMessage: { buttons: names.map(name => ({ name })), messageVersion: 1 } }
	})

	it('maps the first button to the flow name WA Web uses', () => {
		expect(getNativeFlowName(withButtons('quick_reply'))).toBe('quick_reply')
		expect(getNativeFlowName(withButtons('cta_url', 'cta_call'))).toBe('cta_url')
		expect(getNativeFlowName(withButtons('review_and_pay'))).toBe('order_details')
		expect(getNativeFlowName(withButtons('review_order'))).toBe('order_status')
	})

	it('uses mixed for buttons WA Web does not know and for interactive messages without buttons', () => {
		expect(getNativeFlowName(withButtons('single_select'))).toBe('mixed')
		expect(getNativeFlowName(withButtons('constructor'))).toBe('mixed')
		expect(getNativeFlowName(withButtons('__proto__'))).toBe('mixed')
		expect(getNativeFlowName({ buttonsMessage: { buttons: [{ nativeFlowInfo: { name: 'toString' } }] } })).toBe('mixed')
		expect(getNativeFlowName({ interactiveMessage: { body: { text: 'x' }, carouselMessage: { cards: [] } } })).toBe(
			'mixed'
		)
	})

	it('returns undefined for other messages', () => {
		expect(getNativeFlowName({ conversation: 'x' })).toBeUndefined()
		expect(getNativeFlowName({ buttonsMessage: { buttons: [{ buttonId: 'a' }] } })).toBeUndefined()
	})
})

describe('getBizNodeForMessage', () => {
	it('returns the interactive native_flow node for interactive messages', () => {
		expect(
			getBizNodeForMessage({
				interactiveMessage: { nativeFlowMessage: { buttons: [{ name: 'cta_url' }], messageVersion: 1 } }
			})
		).toEqual({
			tag: 'biz',
			attrs: {},
			content: [
				{
					tag: 'interactive',
					attrs: { type: 'native_flow', v: '1' },
					content: [{ tag: 'native_flow', attrs: { name: 'cta_url' } }]
				}
			]
		})
	})

	const hosted = (child: object) => ({
		tag: 'biz',
		attrs: { actual_actors: '2', host_storage: '2', privacy_mode_ts: expect.stringMatching(/^\d+$/) },
		content: [child, { tag: 'quality_control', attrs: { source_type: 'third_party' } }]
	})

	it('sends lists as from a hosted business, the form the phone apps render', () => {
		const expected = hosted({ tag: 'list', attrs: { type: 'product_list', v: '2' } })
		expect(
			getBizNodeForMessage({ listMessage: { listType: proto.Message.ListMessage.ListType.SINGLE_SELECT } })
		).toEqual(expected)
		expect(
			getBizNodeForMessage({ listMessage: { listType: proto.Message.ListMessage.ListType.PRODUCT_LIST } })
		).toEqual(expected)
	})

	it('sends reply buttons as from a hosted business, also inside wrappers', () => {
		const buttons = { buttonsMessage: { buttons: [{ buttonId: 'a' }], headerType: 1 } }
		const expected = hosted({
			tag: 'interactive',
			attrs: { type: 'native_flow', v: '1' },
			content: [{ tag: 'native_flow', attrs: { v: '9', name: 'mixed' } }]
		})
		expect(getBizNodeForMessage(buttons)).toEqual(expected)
		expect(getBizNodeForMessage({ viewOnceMessage: { message: buttons } })).toEqual(expected)
		expect(getBizNodeForMessage({ documentWithCaptionMessage: { message: buttons } })).toEqual(expected)
	})

	it('stamps privacy_mode_ts with the current time in seconds', () => {
		jest.useFakeTimers({ now: new Date('2026-12-11T12:00:00Z') })
		try {
			expect(getBizNodeForMessage({ listMessage: {} })?.attrs.privacy_mode_ts).toBe('1796990400')
		} finally {
			jest.useRealTimers()
		}
	})

	it('returns nothing for text, templates and responses', () => {
		expect(getBizNodeForMessage({ conversation: 'x' })).toBeUndefined()
		expect(getBizNodeForMessage({ templateMessage: { hydratedTemplate: {} } })).toBeUndefined()
		expect(
			getBizNodeForMessage({ interactiveResponseMessage: { nativeFlowResponseMessage: { name: 'x' } } })
		).toBeUndefined()
	})
})

describe('getInteractiveResponse', () => {
	const contextInfo = { stanzaId: 'ORIG', participant: '9@s.whatsapp.net' }

	it('reads buttons, template and list replies', () => {
		expect(
			getInteractiveResponse({
				buttonsResponseMessage: { selectedButtonId: 'yes', selectedDisplayText: 'Yes', contextInfo }
			})
		).toEqual({ type: 'buttons', id: 'yes', text: 'Yes', quotedId: 'ORIG', quotedParticipant: '9@s.whatsapp.net' })

		expect(
			getInteractiveResponse({
				templateButtonReplyMessage: {
					selectedId: 'a',
					selectedDisplayText: 'A',
					selectedIndex: 2,
					selectedCarouselCardIndex: 1
				}
			})
		).toEqual({
			type: 'template',
			id: 'a',
			text: 'A',
			index: 2,
			carouselCardIndex: 1,
			quotedId: undefined,
			quotedParticipant: undefined
		})

		expect(
			getInteractiveResponse({
				listResponseMessage: {
					title: 'Tea',
					description: 'Hot',
					listType: proto.Message.ListResponseMessage.ListType.SINGLE_SELECT,
					singleSelectReply: { selectedRowId: 'tea' },
					contextInfo
				}
			})
		).toMatchObject({ type: 'list', id: 'tea', title: 'Tea', description: 'Hot', quotedId: 'ORIG' })
	})

	it('reads native flow responses from a full WAMessage and parses params', () => {
		const msg: WAMessage = {
			key: { remoteJid: '1@s.whatsapp.net', id: 'X', fromMe: false },
			message: {
				interactiveResponseMessage: {
					body: { text: 'Tea' },
					nativeFlowResponseMessage: { name: 'single_select', paramsJson: '{"id":"tea"}', version: 1 },
					contextInfo
				}
			}
		}
		expect(getInteractiveResponse(msg)).toEqual({
			type: 'native_flow',
			name: 'single_select',
			version: 1,
			paramsJson: '{"id":"tea"}',
			params: { id: 'tea' },
			id: 'tea',
			text: 'Tea',
			quotedId: 'ORIG',
			quotedParticipant: '9@s.whatsapp.net'
		})
	})

	it('tolerates invalid paramsJson and ignores other messages', () => {
		expect(
			getInteractiveResponse({
				interactiveResponseMessage: { nativeFlowResponseMessage: { name: 'x', paramsJson: '{', version: 1 } }
			})
		).toMatchObject({ type: 'native_flow', name: 'x', params: undefined, id: undefined })
		expect(getInteractiveResponse({ conversation: 'hi' })).toBeUndefined()
		expect(getInteractiveResponse(undefined)).toBeUndefined()
	})
})
