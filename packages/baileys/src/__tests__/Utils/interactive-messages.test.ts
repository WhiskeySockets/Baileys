import P from 'pino'
import { proto } from '../../../WAProto/index.js'
import type { AnyMessageContent, MessageContentGenerationOptions, WAMessage } from '../../Types'
import {
	buildButtonsMessage,
	buildReplyButtons,
	buildTemplateMessage,
	getBizNodeForMessage,
	getInteractiveResponse,
	getNativeFlowName,
	patchInteractiveMessageForDevice
} from '../../Utils/interactive-messages'
import {
	assertMediaContent,
	extractMessageContent,
	generateWAMessageContent,
	generateWAMessageFromContent,
	getContentType
} from '../../Utils/messages'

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

	it('builds a send_location button', async () => {
		const msg = await generate({
			interactive: { body: 'Where?', nativeFlow: { buttons: [{ type: 'send_location', text: 'Share' }] } }
		})
		expect(msg.interactiveMessage!.nativeFlowMessage!.buttons).toEqual([
			{ name: 'send_location', buttonParamsJson: '{"display_text":"Share"}' }
		])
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
		).rejects.toThrow('image or video header')
		await expect(generate({ interactive: { body: 'x' } })).rejects.toThrow('exactly one')
	})

	it('rejects a raw buttonsMessage and deprecated buttons builders', async () => {
		const raw = { buttonsMessage: { contentText: 'x', buttons: [{ buttonId: 'a' }] } } as unknown as AnyMessageContent
		await expect(generate(raw)).rejects.toThrow('use replyButtons')
		await expect(
			buildButtonsMessage({ body: 'x', buttons: [{ id: 'a', text: 'A' }] }, async () => ({}))
		).rejects.toThrow('use replyButtons')
		expect(() => buildReplyButtons([{ id: 'a', text: 'A' }])).toThrow('use replyButtons')
	})

	it('sends reply buttons as native flow quick replies', async () => {
		const plain = await generate({
			replyButtons: { body: 'Continue?', footer: 'f', buttons: [{ id: 'yes', text: 'Yes' }] }
		})
		expect(plain.buttonsMessage).toBeFalsy()
		expect(plain.interactiveMessage).toMatchObject({
			body: { text: 'Continue?' },
			footer: { text: 'f' },
			nativeFlowMessage: {
				buttons: [{ name: 'quick_reply', buttonParamsJson: JSON.stringify({ display_text: 'Yes', id: 'yes' }) }],
				messageVersion: 1
			}
		})

		const titled = await generate({
			replyButtons: { body: 'b', header: { title: 'T' }, buttons: [{ id: 'a', text: 'A' }] }
		})
		expect(titled.interactiveMessage?.header).toMatchObject({ title: 'T', hasMediaAttachment: false })

		const image = await generate({
			replyButtons: { body: 'caption', header: { image: Buffer.from('i') }, buttons: [{ id: 'a', text: 'A' }] }
		})
		expect(image.interactiveMessage?.header?.hasMediaAttachment).toBe(true)
		expect(image.interactiveMessage?.header?.imageMessage?.directPath).toBe('/test')

		const fromProto = await generate({
			replyButtons: {
				body: 'b',
				buttons: [
					{ buttonId: 'p', buttonText: { displayText: 'P' } },
					{ nativeFlowInfo: { name: 'cta_url', paramsJson: '{"url":"https://x"}' } }
				]
			}
		})
		expect(fromProto.interactiveMessage?.nativeFlowMessage?.buttons).toEqual([
			{ name: 'quick_reply', buttonParamsJson: JSON.stringify({ display_text: 'P', id: 'p' }) },
			{ name: 'cta_url', buttonParamsJson: '{"url":"https://x"}' }
		])

		await expect(generate({ replyButtons: { body: 'b', buttons: [] } })).rejects.toThrow('must not be empty')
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

	it.each([
		['image', { image: Buffer.from('i') }, 'imageMessage'],
		['video', { video: Buffer.from('v') }, 'videoMessage'],
		['document', { document: Buffer.from('d'), mimetype: 'text/plain' }, 'documentMessage'],
		['location', { location: { degreesLatitude: 1, degreesLongitude: 2 } }, 'locationMessage']
	] as const)('puts the %s header of a template in its own field', async (_, header, field) => {
		const media = {
			imageMessage: { url: 'image' },
			videoMessage: { url: 'video' },
			documentMessage: { url: 'document' },
			locationMessage: { degreesLatitude: 1, degreesLongitude: 2 }
		}
		const prepared: unknown[] = []
		const { hydratedTemplate } = await buildTemplateMessage(
			{ body: 'x', header, buttons: [{ type: 'quick_reply', id: 'a', text: 'A' }] },
			async input => {
				prepared.push(input)
				return media
			}
		)
		// a location has nothing to upload
		expect(prepared).toMatchObject(field === 'locationMessage' ? [] : [header])
		const set = Object.keys(media).filter(key => hydratedTemplate![key as keyof typeof media])
		expect(set).toEqual([field])
		expect(hydratedTemplate![field]).toEqual(media[field])
	})

	it('rejects a template document header without a mimetype', async () => {
		await expect(
			generate({
				template: {
					body: 'x',
					header: { document: Buffer.from('d') },
					buttons: [{ type: 'quick_reply', id: 'a', text: 'A' }]
				}
			})
		).rejects.toThrow('mimetype')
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

describe('copy button', () => {
	const copy = { type: 'cta_copy', text: 'Copy code', code: 'SAVE10' } as const
	const paramsJson = JSON.stringify({ display_text: 'Copy code', copy_code: 'SAVE10' })
	const { HeaderType, Button } = proto.Message.ButtonsMessage
	const phoneJid = '22222@s.whatsapp.net'
	const phoneZeroJid = '22222:0@s.whatsapp.net'
	const phoneLid = '99999@lid'
	const linkedJid = '22222:50@s.whatsapp.net'
	const linkedLid = '99999:3@lid'

	it('keeps canonical interactiveMessage in auto mode and patches single text-only cta_copy to buttonsMessage for phones only', async () => {
		const msg = await generate({ interactive: { body: 'Your code: SAVE10', nativeFlow: { buttons: [copy] } } })
		expect(msg.interactiveMessage).toBeTruthy()
		expect(msg.buttonsMessage).toBeFalsy()

		for (const jid of [phoneJid, phoneZeroJid, phoneLid]) {
			const patched = patchInteractiveMessageForDevice(msg, jid)
			expect(patched.interactiveMessage).toBeUndefined()
			expect(patched.buttonsMessage).toEqual({
				headerType: HeaderType.EMPTY,
				contentText: 'Your code: SAVE10',
				buttons: [
					{
						buttonId: 'copy',
						buttonText: { displayText: 'Copy code' },
						type: Button.Type.NATIVE_FLOW,
						nativeFlowInfo: { name: 'cta_copy', paramsJson }
					}
				]
			})
			expect(patched.messageContextInfo).toEqual(msg.messageContextInfo)
			const roundTripped = proto.Message.decode(proto.Message.encode(patched).finish())
			expect(roundTripped.buttonsMessage?.contentText).toBe('Your code: SAVE10')
		}

		for (const jid of [linkedJid, linkedLid]) {
			expect(patchInteractiveMessageForDevice(msg, jid)).toBe(msg)
		}
	})

	it('preserves title, footer, mentions, quoted context and expiration when patching to buttonsMessage', async () => {
		const content = await generate({
			interactive: { header: { title: 'Sale' }, body: 'b', footer: 'Shop', nativeFlow: { buttons: [copy] } },
			mentions: ['1@s.whatsapp.net']
		})
		const full = generateWAMessageFromContent(phoneJid, content, {
			userJid: '11111@s.whatsapp.net',
			ephemeralExpiration: 86400,
			quoted: {
				key: { remoteJid: phoneJid, id: 'Q1', fromMe: false },
				message: { conversation: 'send code' }
			}
		})

		const patched = patchInteractiveMessageForDevice(full.message!, phoneJid)
		expect(patched.buttonsMessage).toMatchObject({
			headerType: HeaderType.TEXT,
			text: 'Sale',
			contentText: 'b',
			footerText: 'Shop',
			contextInfo: {
				mentionedJid: ['1@s.whatsapp.net'],
				expiration: 86400,
				stanzaId: 'Q1'
			}
		})
		expect(patched.messageContextInfo).toEqual(full.message!.messageContextInfo)
	})

	it('wraps media-header and multi-button cta_copy in documentWithCaptionMessage for phones only', async () => {
		const withImage = await generate({
			interactive: { header: { image: Buffer.from('i') }, body: 'b', nativeFlow: { buttons: [copy] } }
		})
		const multiButton = await generate({
			interactive: {
				body: 'b',
				nativeFlow: { buttons: [copy, { type: 'cta_url', text: 'Open', url: 'https://example.com' }] }
			}
		})
		const badJson = await generate({
			interactive: { body: 'b', nativeFlow: { buttons: [{ name: 'cta_copy', buttonParamsJson: '{' }] } }
		})

		for (const msg of [withImage, multiButton, badJson]) {
			const forPhone = patchInteractiveMessageForDevice(msg, phoneJid)
			expect(forPhone.buttonsMessage).toBeUndefined()
			expect(forPhone.interactiveMessage).toBeUndefined()
			expect(forPhone.documentWithCaptionMessage?.message?.interactiveMessage).toBe(msg.interactiveMessage)
			expect(forPhone.messageContextInfo).toEqual(msg.messageContextInfo)
			const roundTripped = proto.Message.decode(proto.Message.encode(forPhone).finish())
			expect(roundTripped.documentWithCaptionMessage?.message?.interactiveMessage?.body?.text).toBe('b')

			expect(patchInteractiveMessageForDevice(msg, linkedJid)).toBe(msg)
		}
	})

	it('patches inside deviceSentMessage for own primary phone and leaves own linked device unwrapped', async () => {
		const inner = await generate({ interactive: { body: 'b', nativeFlow: { buttons: [copy] } } })
		const dsm: proto.IMessage = {
			deviceSentMessage: { destinationJid: phoneJid, message: inner },
			messageContextInfo: inner.messageContextInfo
		}

		const forOwnPhone = patchInteractiveMessageForDevice(dsm, '11111@s.whatsapp.net')
		expect(forOwnPhone.deviceSentMessage?.destinationJid).toBe(phoneJid)
		expect(forOwnPhone.deviceSentMessage?.message?.buttonsMessage?.contentText).toBe('b')
		expect(forOwnPhone.deviceSentMessage?.message?.interactiveMessage).toBeUndefined()

		const forOwnWeb = patchInteractiveMessageForDevice(dsm, '11111:3@s.whatsapp.net')
		expect(forOwnWeb).toBe(dsm)
	})

	it('patches raw cta_copy buttons and cta_copy sent through replyButtons', async () => {
		const raw = await generate({
			interactive: { body: 'b', nativeFlow: { buttons: [{ name: 'cta_copy', buttonParamsJson: paramsJson }] } }
		})
		expect(patchInteractiveMessageForDevice(raw, phoneJid).buttonsMessage?.buttons?.[0]?.nativeFlowInfo).toEqual({
			name: 'cta_copy',
			paramsJson
		})

		const reply = await generate({
			replyButtons: { body: 'b', buttons: [{ nativeFlowInfo: { name: 'cta_copy', paramsJson } }] }
		})
		expect(
			patchInteractiveMessageForDevice(reply, phoneJid).buttonsMessage?.buttons?.[0]?.buttonText?.displayText
		).toBe('Copy code')
	})

	it('supports explicit buttons, wrapped and interactive copyButtonFormat modes without per-device patching', async () => {
		const asButtons = await generate({
			interactive: {
				header: { title: 'Sale' },
				body: 'Your code: SAVE10',
				footer: 'Shop',
				nativeFlow: { buttons: [copy], copyButtonFormat: 'buttons' }
			},
			mentions: ['1@s.whatsapp.net']
		})
		expect(asButtons.buttonsMessage).toMatchObject({
			headerType: HeaderType.TEXT,
			text: 'Sale',
			contentText: 'Your code: SAVE10',
			footerText: 'Shop',
			contextInfo: { mentionedJid: ['1@s.whatsapp.net'] }
		})
		expect(patchInteractiveMessageForDevice(asButtons, phoneJid)).toBe(asButtons)
		expect(patchInteractiveMessageForDevice(asButtons, linkedJid)).toBe(asButtons)

		const asWrapped = await generate({
			interactive: {
				header: { image: Buffer.from('i') },
				body: 'Code',
				nativeFlow: { buttons: [copy], copyButtonFormat: 'wrapped' }
			},
			mentions: ['1@s.whatsapp.net'],
			contextInfo: { isForwarded: true }
		})
		expect(asWrapped.documentWithCaptionMessage?.message?.interactiveMessage?.body?.text).toBe('Code')
		expect(asWrapped.documentWithCaptionMessage?.message?.interactiveMessage?.contextInfo).toMatchObject({
			mentionedJid: ['1@s.whatsapp.net'],
			isForwarded: true
		})
		expect(patchInteractiveMessageForDevice(asWrapped, phoneJid)).toBe(asWrapped)
		expect(patchInteractiveMessageForDevice(asWrapped, linkedJid)).toBe(asWrapped)

		const asInteractive = await generate({
			interactive: { body: 'Code', nativeFlow: { buttons: [copy], copyButtonFormat: 'interactive' } }
		})
		expect(asInteractive.interactiveMessage).toBeTruthy()
		expect(patchInteractiveMessageForDevice(asInteractive, phoneJid)).toBe(asInteractive)
		expect(patchInteractiveMessageForDevice(asInteractive, linkedJid)).toBe(asInteractive)
	})

	it('leaves carousels with cta_copy and non-copy interactive messages untouched on every device', async () => {
		const carousel = await generate({
			interactive: { body: 'b', carousel: { cards: [{ header: { image: Buffer.from('i') }, buttons: [copy] }] } }
		})
		const quickReply = await generate({
			interactive: { body: 'b', nativeFlow: { buttons: [{ type: 'quick_reply', id: 'a', text: 'A' }] } }
		})
		const url = await generate({
			interactive: {
				body: 'b',
				nativeFlow: { buttons: [{ type: 'cta_url', text: 'Open', url: 'https://example.com' }] }
			}
		})
		for (const msg of [carousel, quickReply, url]) {
			expect(patchInteractiveMessageForDevice(msg, phoneJid)).toBe(msg)
			expect(patchInteractiveMessageForDevice(msg, linkedJid)).toBe(msg)
		}
	})
})

describe('media in an interactive header', () => {
	it('is extracted, so it can be downloaded and re-uploaded', () => {
		const imageMessage = {
			mediaKey: new Uint8Array([1]),
			directPath: '/v/t62/x.enc',
			url: 'https://mmg.whatsapp.net/x'
		}
		const message: proto.IMessage = {
			interactiveMessage: { header: { hasMediaAttachment: true, imageMessage }, body: { text: 'hi' } }
		}

		expect(extractMessageContent(message)).toEqual({ imageMessage })
		expect(assertMediaContent(message)).toBe(imageMessage)
	})

	it('leaves an interactive message without media as it is', () => {
		const message: proto.IMessage = { interactiveMessage: { header: { title: 'T' }, body: { text: 'hi' } } }
		expect(extractMessageContent(message)).toEqual(message)
	})
})

describe('getNativeFlowName', () => {
	const withButtons = (...names: string[]): proto.IMessage => ({
		interactiveMessage: { nativeFlowMessage: { buttons: names.map(name => ({ name })), messageVersion: 1 } }
	})

	it('uses mixed for every interactive message, whatever its buttons', () => {
		for (const names of [
			['quick_reply'],
			['cta_url', 'cta_call'],
			['review_and_pay'],
			['cta_url', 'quick_reply'],
			['single_select'],
			['constructor']
		]) {
			expect(getNativeFlowName(withButtons(...names))).toBe('mixed')
		}

		expect(getNativeFlowName({ interactiveMessage: { body: { text: 'x' }, carouselMessage: { cards: [] } } })).toBe(
			'mixed'
		)
	})

	it('returns undefined for other messages', () => {
		expect(getNativeFlowName({ conversation: 'x' })).toBeUndefined()
		expect(getNativeFlowName({ buttonsMessage: { buttons: [{ buttonId: 'a' }] } })).toBeUndefined()
		expect(
			getNativeFlowName({ buttonsMessage: { buttons: [{ nativeFlowInfo: { name: 'review_and_pay' } }] } })
		).toBeUndefined()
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
					content: [{ tag: 'native_flow', attrs: { v: '9', name: 'mixed' } }]
				}
			]
		})
	})

	it('sends every list with type product_list, without hosting attributes', () => {
		expect(
			getBizNodeForMessage({ listMessage: { listType: proto.Message.ListMessage.ListType.SINGLE_SELECT } })
		).toEqual({ tag: 'biz', attrs: {}, content: [{ tag: 'list', attrs: { type: 'product_list', v: '2' } }] })
		expect(
			getBizNodeForMessage({ listMessage: { listType: proto.Message.ListMessage.ListType.PRODUCT_LIST } })
		).toEqual({ tag: 'biz', attrs: {}, content: [{ tag: 'list', attrs: { type: 'product_list', v: '2' } }] })
	})

	it('names a copy button cta_copy, and mixed when a business account sends it', () => {
		const message: proto.IMessage = {
			buttonsMessage: { buttons: [{ type: 2, nativeFlowInfo: { name: 'cta_copy', paramsJson: '{}' } }] }
		}
		const node = (name: string) => ({
			tag: 'biz',
			attrs: {},
			content: [
				{
					tag: 'interactive',
					attrs: { type: 'native_flow', v: '1' },
					content: [{ tag: 'native_flow', attrs: { v: '9', name } }]
				}
			]
		})
		expect(getBizNodeForMessage(message)).toEqual(node('cta_copy'))
		expect(getBizNodeForMessage({ viewOnceMessage: { message } })).toEqual(node('cta_copy'))
		expect(getBizNodeForMessage(message, { isBusinessAccount: false })).toEqual(node('cta_copy'))
		expect(getBizNodeForMessage(message, { isBusinessAccount: true })).toEqual(node('mixed'))
	})

	it('returns no biz node for any other buttons message, which Baileys never sends', () => {
		const buttons = { buttonsMessage: { buttons: [{ buttonId: 'a' }], headerType: 1 } }
		expect(getBizNodeForMessage(buttons)).toBeUndefined()
		expect(getBizNodeForMessage({ viewOnceMessage: { message: buttons } })).toBeUndefined()
		expect(
			getBizNodeForMessage({ buttonsMessage: { buttons: [{ nativeFlowInfo: { name: 'review_and_pay' } }] } })
		).toBeUndefined()
	})

	it('never sends hosted business attributes', () => {
		const messages: proto.IMessage[] = [
			{ listMessage: {} },
			{ interactiveMessage: { nativeFlowMessage: { buttons: [{ name: 'quick_reply' }] } } }
		]
		for (const message of messages) {
			const node = getBizNodeForMessage(message)!
			expect(node.attrs).toEqual({})
			expect((node.content as { tag: string }[]).map(child => child.tag)).not.toContain('quality_control')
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
