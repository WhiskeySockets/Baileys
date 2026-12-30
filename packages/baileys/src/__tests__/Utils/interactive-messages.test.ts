import { Boom } from '@hapi/boom'
import { jest } from '@jest/globals'
import P from 'pino'
import { proto } from '../../../WAProto/index.js'
import type { AnyMessageContent, MessageContentGenerationOptions, WAMessage } from '../../Types'
import {
	buildButtonsMessage,
	buildNativeFlowButton,
	buildReplyButtons,
	buildTemplateMessage,
	getBizNodeForMessage,
	getInteractiveResponse,
	getNativeFlowName,
	patchInteractiveMessageForDevice,
	replyButtonsToInteractive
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

	it('asks for the in-app browser only when webview is set', async () => {
		const msg = await generate({
			interactive: {
				body: 'Book a table',
				nativeFlow: {
					buttons: [
						{ type: 'cta_url', text: 'Book', url: 'https://example.com', webview: true },
						{ type: 'cta_url', text: 'Menu', url: 'https://example.com', webview: false }
					]
				}
			}
		})

		const buttons = msg.interactiveMessage!.nativeFlowMessage!.buttons!
		expect(params(buttons[0]?.buttonParamsJson)).toEqual({
			display_text: 'Book',
			url: 'https://example.com',
			webview_interaction: true
		})
		expect(params(buttons[1]?.buttonParamsJson)).toEqual({ display_text: 'Menu', url: 'https://example.com' })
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
	const phoneJid = '22222@s.whatsapp.net'
	const phoneZeroJid = '22222:0@s.whatsapp.net'
	const phoneLid = '99999@lid'
	const linkedJid = '22222:50@s.whatsapp.net'
	const linkedLid = '99999:3@lid'

	it('keeps canonical interactiveMessage in auto mode and patches text-only cta_copy to limited_time_offer for phones only', async () => {
		const msg = await generate({ interactive: { body: 'Your code: SAVE10', nativeFlow: { buttons: [copy] } } })
		expect(msg.interactiveMessage).toBeTruthy()
		expect(msg.buttonsMessage).toBeFalsy()

		for (const jid of [phoneJid, phoneZeroJid, phoneLid]) {
			const patched = patchInteractiveMessageForDevice(msg, jid)
			expect(patched.buttonsMessage).toBeUndefined()
			expect(patched.documentWithCaptionMessage).toBeUndefined()
			expect(patched.interactiveMessage?.nativeFlowMessage?.buttons).toEqual([])
			expect(JSON.parse(patched.interactiveMessage?.nativeFlowMessage?.messageParamsJson ?? '{}')).toEqual({
				limited_time_offer: { text: 'Copy code', url: '', copy_code: 'SAVE10' }
			})
			expect(patched.messageContextInfo).toEqual(msg.messageContextInfo)
			const roundTripped = proto.Message.decode(proto.Message.encode(patched).finish())
			expect(roundTripped.interactiveMessage?.body?.text).toBe('Your code: SAVE10')
		}

		for (const jid of [linkedJid, linkedLid]) {
			expect(patchInteractiveMessageForDevice(msg, jid)).toBe(msg)
		}
	})

	it('preserves title, footer, mentions, quoted context and expiration when patching to limited_time_offer', async () => {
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
		expect(patched.interactiveMessage).toMatchObject({
			body: { text: 'b' },
			footer: { text: 'Shop' },
			contextInfo: {
				mentionedJid: ['1@s.whatsapp.net'],
				expiration: 86400,
				stanzaId: 'Q1'
			}
		})
		expect(JSON.parse(patched.interactiveMessage?.nativeFlowMessage?.messageParamsJson ?? '{}')).toEqual({
			limited_time_offer: { text: 'Sale', url: '', copy_code: 'SAVE10' }
		})
		expect(patched.messageContextInfo).toEqual(full.message!.messageContextInfo)
	})

	it('wraps media-header or malformed cta_copy in documentWithCaptionMessage, and keeps extra buttons alongside LTO', async () => {
		const withImage = await generate({
			interactive: { header: { image: Buffer.from('i') }, body: 'b', nativeFlow: { buttons: [copy] } }
		})
		const badJson = await generate({
			interactive: { body: 'b', nativeFlow: { buttons: [{ name: 'cta_copy', buttonParamsJson: '{' }] } }
		})

		for (const msg of [withImage, badJson]) {
			const forPhone = patchInteractiveMessageForDevice(msg, phoneJid)
			expect(forPhone.buttonsMessage).toBeUndefined()
			expect(forPhone.interactiveMessage).toBeUndefined()
			expect(forPhone.documentWithCaptionMessage?.message?.interactiveMessage).toBe(msg.interactiveMessage)
			expect(forPhone.messageContextInfo).toEqual(msg.messageContextInfo)
			const roundTripped = proto.Message.decode(proto.Message.encode(forPhone).finish())
			expect(roundTripped.documentWithCaptionMessage?.message?.interactiveMessage?.body?.text).toBe('b')

			expect(patchInteractiveMessageForDevice(msg, linkedJid)).toBe(msg)
		}

		const multiButton = await generate({
			interactive: {
				body: 'b',
				nativeFlow: { buttons: [copy, { type: 'cta_url', text: 'Open', url: 'https://example.com' }] }
			}
		})
		const multiPhone = patchInteractiveMessageForDevice(multiButton, phoneJid)
		expect(multiPhone.interactiveMessage?.nativeFlowMessage?.buttons).toHaveLength(1)
		expect(multiPhone.interactiveMessage?.nativeFlowMessage?.buttons?.[0]?.name).toBe('cta_url')
		expect(JSON.parse(multiPhone.interactiveMessage?.nativeFlowMessage?.messageParamsJson ?? '{}')).toEqual({
			limited_time_offer: { text: 'Copy code', url: '', copy_code: 'SAVE10' }
		})
		expect(patchInteractiveMessageForDevice(multiButton, linkedJid)).toBe(multiButton)
	})

	it('patches inside deviceSentMessage for own primary phone and leaves own linked device unwrapped', async () => {
		const inner = await generate({ interactive: { body: 'b', nativeFlow: { buttons: [copy] } } })
		const dsm: proto.IMessage = {
			deviceSentMessage: { destinationJid: phoneJid, message: inner },
			messageContextInfo: inner.messageContextInfo
		}

		const forOwnPhone = patchInteractiveMessageForDevice(dsm, '11111@s.whatsapp.net')
		expect(forOwnPhone.deviceSentMessage?.destinationJid).toBe(phoneJid)
		expect(
			JSON.parse(
				forOwnPhone.deviceSentMessage?.message?.interactiveMessage?.nativeFlowMessage?.messageParamsJson ?? '{}'
			)
		).toEqual({
			limited_time_offer: { text: 'Copy code', url: '', copy_code: 'SAVE10' }
		})

		const forOwnWeb = patchInteractiveMessageForDevice(dsm, '11111:3@s.whatsapp.net')
		expect(forOwnWeb).toBe(dsm)
	})

	it('patches raw cta_copy buttons and cta_copy sent through replyButtons', async () => {
		const raw = await generate({
			interactive: { body: 'b', nativeFlow: { buttons: [{ name: 'cta_copy', buttonParamsJson: paramsJson }] } }
		})
		expect(
			JSON.parse(
				patchInteractiveMessageForDevice(raw, phoneJid).interactiveMessage?.nativeFlowMessage?.messageParamsJson ?? '{}'
			)
		).toEqual({
			limited_time_offer: { text: 'Copy code', url: '', copy_code: 'SAVE10' }
		})

		const reply = await generate({
			replyButtons: { body: 'b', buttons: [{ nativeFlowInfo: { name: 'cta_copy', paramsJson } }] }
		})
		expect(
			JSON.parse(
				patchInteractiveMessageForDevice(reply, phoneJid).interactiveMessage?.nativeFlowMessage?.messageParamsJson ??
					'{}'
			)
		).toEqual({
			limited_time_offer: { text: 'Copy code', url: '', copy_code: 'SAVE10' }
		})
	})

	it('supports explicit offer, wrapped, interactive copyButtonFormat modes and limitedTimeOffer option', async () => {
		const asOffer = await generate({
			interactive: {
				header: { title: 'Sale' },
				body: 'Code',
				nativeFlow: { buttons: [copy], copyButtonFormat: 'offer' }
			}
		})
		expect(asOffer.interactiveMessage?.nativeFlowMessage?.buttons).toEqual([])
		expect(JSON.parse(asOffer.interactiveMessage?.nativeFlowMessage?.messageParamsJson ?? '{}')).toEqual({
			limited_time_offer: { text: 'Sale', url: '', copy_code: 'SAVE10' }
		})
		expect(patchInteractiveMessageForDevice(asOffer, phoneJid)).toBe(asOffer)
		expect(patchInteractiveMessageForDevice(asOffer, linkedJid)).toBe(asOffer)

		const directLto = await generate({
			interactive: {
				body: 'Promo',
				nativeFlow: {
					buttons: [],
					limitedTimeOffer: { text: 'Flash Deal', copyCode: 'FLASH10', expirationTime: 1800000000000 }
				}
			}
		})
		expect(JSON.parse(directLto.interactiveMessage?.nativeFlowMessage?.messageParamsJson ?? '{}')).toEqual({
			limited_time_offer: { text: 'Flash Deal', url: '', copy_code: 'FLASH10', expiration_time: 1800000000000 }
		})
		expect(patchInteractiveMessageForDevice(directLto, phoneJid)).toBe(directLto)
		const directLtoForWeb = patchInteractiveMessageForDevice(directLto, linkedJid)
		expect(directLtoForWeb.interactiveMessage?.nativeFlowMessage?.buttons).toEqual([
			{
				name: 'cta_copy',
				buttonParamsJson: JSON.stringify({ display_text: 'Flash Deal: FLASH10', copy_code: 'FLASH10' })
			}
		])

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

	it('adapts limitedTimeOffer for linked devices cleanly without mutating the phone copy', async () => {
		const phoneJid = '5511999999999@s.whatsapp.net'
		const linkedJid = '5511999999999:50@s.whatsapp.net'

		// 1. Code only: strips limited_time_offer and drops messageParamsJson
		const codeOnly = await generate({
			interactive: {
				body: 'Promo',
				footer: 'Footer',
				nativeFlow: { buttons: [], limitedTimeOffer: { text: 'Deal', copyCode: 'CODE1' } }
			}
		})
		const codeOnlyLinked = patchInteractiveMessageForDevice(codeOnly, linkedJid)
		expect(codeOnlyLinked.interactiveMessage?.nativeFlowMessage?.messageParamsJson).toBeUndefined()
		expect(codeOnlyLinked.interactiveMessage?.nativeFlowMessage?.buttons).toEqual([
			{ name: 'cta_copy', buttonParamsJson: JSON.stringify({ display_text: 'Deal: CODE1', copy_code: 'CODE1' }) }
		])
		expect(codeOnlyLinked.interactiveMessage?.footer?.text).toBe('Footer')
		// Original phone copy is not mutated
		expect(codeOnly.interactiveMessage?.nativeFlowMessage?.messageParamsJson).toContain('limited_time_offer')
		expect(patchInteractiveMessageForDevice(codeOnly, phoneJid)).toBe(codeOnly)

		// 2. Code + countdown: strips limited_time_offer
		const withCountdown = await generate({
			interactive: {
				body: 'Flash',
				nativeFlow: {
					buttons: [],
					limitedTimeOffer: { text: 'Flash Deal', copyCode: 'FLASH10', expirationTime: 1800000000000 }
				}
			}
		})
		const withCountdownLinked = patchInteractiveMessageForDevice(withCountdown, linkedJid)
		expect(withCountdownLinked.interactiveMessage?.nativeFlowMessage?.messageParamsJson).toBeUndefined()
		expect(withCountdownLinked.interactiveMessage?.nativeFlowMessage?.buttons).toEqual([
			{
				name: 'cta_copy',
				buttonParamsJson: JSON.stringify({ display_text: 'Flash Deal: FLASH10', copy_code: 'FLASH10' })
			}
		])

		// 3. Code + cta_url: strips limited_time_offer, keeps cta_url and adds cta_copy
		const withUrl = await generate({
			interactive: {
				body: 'Promo + Link',
				nativeFlow: {
					buttons: [{ type: 'cta_url', text: 'Site', url: 'https://baileys.wiki' }],
					limitedTimeOffer: { text: 'Promo', copyCode: 'LINK10' }
				}
			}
		})
		const withUrlLinked = patchInteractiveMessageForDevice(withUrl, linkedJid)
		expect(withUrlLinked.interactiveMessage?.nativeFlowMessage?.messageParamsJson).toBeUndefined()
		expect(withUrlLinked.interactiveMessage?.nativeFlowMessage?.buttons?.map(b => b.name)).toEqual([
			'cta_url',
			'cta_copy'
		])

		// 4. Image + code: keeps header media, strips limited_time_offer, adds cta_copy
		const withImage = await generate({
			interactive: {
				header: { image: Buffer.from('img') },
				body: 'Image Promo',
				nativeFlow: { buttons: [], limitedTimeOffer: { text: 'Img Deal', copyCode: 'IMG10' } }
			}
		})
		const withImageLinked = patchInteractiveMessageForDevice(withImage, linkedJid)
		expect(withImageLinked.interactiveMessage?.header?.imageMessage).toBeTruthy()
		expect(withImageLinked.interactiveMessage?.nativeFlowMessage?.messageParamsJson).toBeUndefined()
		expect(withImageLinked.interactiveMessage?.nativeFlowMessage?.buttons).toEqual([
			{ name: 'cta_copy', buttonParamsJson: JSON.stringify({ display_text: 'Img Deal: IMG10', copy_code: 'IMG10' }) }
		])

		// 5. Existing cta_copy with the same code: strips limited_time_offer without duplicating button
		const sameCopy = await generate({
			interactive: {
				body: 'Same code',
				nativeFlow: {
					buttons: [{ type: 'cta_copy', text: 'Copy', code: 'DUP10' }],
					limitedTimeOffer: { text: 'Offer', copyCode: 'DUP10' }
				}
			}
		})
		const sameCopyLinked = patchInteractiveMessageForDevice(sameCopy, linkedJid)
		expect(sameCopyLinked.interactiveMessage?.nativeFlowMessage?.messageParamsJson).toBeUndefined()
		expect(sameCopyLinked.interactiveMessage?.nativeFlowMessage?.buttons).toHaveLength(1)

		// 6. Other messageParamsJson keys are preserved when limited_time_offer is stripped
		const withExtraParams = await generate({
			interactive: {
				body: 'Extra params',
				nativeFlow: {
					buttons: [],
					messageParamsJson: JSON.stringify({ bottom_sheet: { in_thread_buttons_limit: 2 } }),
					limitedTimeOffer: { text: 'Deal', copyCode: 'EXTRA10' }
				}
			}
		})
		const withExtraParamsLinked = patchInteractiveMessageForDevice(withExtraParams, linkedJid)
		expect(JSON.parse(withExtraParamsLinked.interactiveMessage?.nativeFlowMessage?.messageParamsJson ?? '{}')).toEqual({
			bottom_sheet: { in_thread_buttons_limit: 2 }
		})

		// 7. quick_reply fallback: keeps limited_time_offer card and appends code to body.text
		const withQuickReply = await generate({
			interactive: {
				body: 'Reply promo',
				nativeFlow: {
					buttons: [{ type: 'quick_reply', id: 'q1', text: 'Claimed!' }],
					limitedTimeOffer: { text: 'Offer', copyCode: 'QR10' }
				}
			}
		})
		const withQuickReplyLinked = patchInteractiveMessageForDevice(withQuickReply, linkedJid)
		expect(withQuickReplyLinked.interactiveMessage?.nativeFlowMessage?.messageParamsJson).toContain(
			'limited_time_offer'
		)
		expect(withQuickReplyLinked.interactiveMessage?.nativeFlowMessage?.buttons?.map(b => b.name)).toEqual([
			'quick_reply'
		])
		expect(withQuickReplyLinked.interactiveMessage?.body?.text).toBe('Reply promo\n\nOffer: QR10')

		// 8. Full buttons (3 cta_url): keeps limited_time_offer card and appends code to body.text
		const fullUrlButtons = await generate({
			interactive: {
				body: 'Full URLs',
				nativeFlow: {
					buttons: [
						{ type: 'cta_url', text: 'One', url: 'https://example.com/1' },
						{ type: 'cta_url', text: 'Two', url: 'https://example.com/2' },
						{ type: 'cta_url', text: 'Three', url: 'https://example.com/3' }
					],
					limitedTimeOffer: { text: 'Offer', copyCode: 'FULL10' }
				}
			}
		})
		const fullUrlLinked = patchInteractiveMessageForDevice(fullUrlButtons, linkedJid)
		expect(fullUrlLinked.interactiveMessage?.nativeFlowMessage?.messageParamsJson).toContain('limited_time_offer')
		expect(fullUrlLinked.interactiveMessage?.body?.text).toBe('Full URLs\n\nOffer: FULL10')

		// 9. Full buttons including a cta_copy (different code): removes limited_time_offer card and appends code to body.text
		const fullWithCopy = await generate({
			interactive: {
				body: 'Full with copy',
				nativeFlow: {
					buttons: [
						{ type: 'cta_url', text: 'One', url: 'https://example.com/1' },
						{ type: 'cta_url', text: 'Two', url: 'https://example.com/2' },
						{ type: 'cta_copy', text: 'Other', code: 'OTHER1' }
					],
					limitedTimeOffer: { text: 'Offer', copyCode: 'FULL20' }
				}
			}
		})
		const fullWithCopyLinked = patchInteractiveMessageForDevice(fullWithCopy, linkedJid)
		expect(fullWithCopyLinked.interactiveMessage?.nativeFlowMessage?.messageParamsJson).toBeUndefined()
		expect(fullWithCopyLinked.interactiveMessage?.body?.text).toBe('Full with copy\n\nOffer: FULL20')

		// 10. Whole-value matching: substring in longer code or URL does not suppress body-text fallback
		const partialCodeMatch = await generate({
			interactive: {
				body: 'Use SAVE200 or check https://example.com/deal-expired',
				nativeFlow: {
					buttons: [{ type: 'quick_reply', id: 'q2', text: 'OK' }],
					limitedTimeOffer: { text: 'Offer', copyCode: 'SAVE' }
				}
			}
		})
		const partialCodeLinked = patchInteractiveMessageForDevice(partialCodeMatch, linkedJid)
		expect(partialCodeLinked.interactiveMessage?.body?.text).toBe(
			'Use SAVE200 or check https://example.com/deal-expired\n\nOffer: SAVE'
		)

		const partialUrlMatch = await generate({
			interactive: {
				body: 'See https://example.com/deal-expired for details',
				nativeFlow: {
					buttons: [{ type: 'quick_reply', id: 'q3', text: 'OK' }],
					limitedTimeOffer: { text: 'Deal', url: 'https://example.com/deal' }
				}
			}
		})
		const partialUrlLinked = patchInteractiveMessageForDevice(partialUrlMatch, linkedJid)
		expect(partialUrlLinked.interactiveMessage?.body?.text).toBe(
			'See https://example.com/deal-expired for details\n\nDeal: https://example.com/deal'
		)
	})

	it('warns when sending a wrapped text-only cta_copy message without header media', async () => {
		const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {})
		try {
			await generate({
				interactive: { body: 'Your code: SAVE10', nativeFlow: { buttons: [copy], copyButtonFormat: 'wrapped' } }
			})
			expect(warn).toHaveBeenCalledWith(expect.stringContaining('header media'))

			warn.mockClear()
			await generate({
				interactive: { body: 'Your code: SAVE10', nativeFlow: { buttons: [copy] } }
			})
			expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('header media'))
		} finally {
			warn.mockRestore()
		}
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

	it('returns no biz node for buttons messages, which Baileys never sends', () => {
		const buttons = { buttonsMessage: { buttons: [{ buttonId: 'a' }], headerType: 1 } }
		expect(getBizNodeForMessage(buttons)).toBeUndefined()
		expect(getBizNodeForMessage({ viewOnceMessage: { message: buttons } })).toBeUndefined()
		expect(
			getBizNodeForMessage({
				buttonsMessage: { buttons: [{ type: 2, nativeFlowInfo: { name: 'cta_copy', paramsJson: '{}' } }] }
			})
		).toBeUndefined()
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

	it('flattens galaxy_message v2 screens and v1 response while keeping existing fields', () => {
		const v2ResponseMessage = JSON.stringify({
			version: 2,
			screens: [
				{
					id: 'SCREEN_1',
					components: [
						{ name: 'full_name', type: 'TextInput', label: 'Name', value: 'Ana', sensitive: false },
						{ name: 'cpf', type: 'TextInput', label: { text: 'CPF' }, value: '123', isSensitive: true },
						{ name: '', type: 'TextInput', label: 'skip empty name', value: 'x' },
						{ name: 'bad_sensitive', type: 'TextInput', label: 'skip', value: 'x', sensitive: 'yes' }
					]
				},
				{
					id: 'SCREEN_2',
					components: [{ name: 'full_name', type: 'TextInput', value: 'Ana Silva' }]
				}
			]
		})
		const v2Params = {
			flow_token: 'tok-1',
			wa_flow_response_params: {
				flow_id: '12345',
				flow_name: 'signup',
				title: 'Sign up',
				response_message: v2ResponseMessage
			}
		}
		const v2ParamsJson = JSON.stringify(v2Params)
		const v2 = getInteractiveResponse({
			interactiveResponseMessage: {
				body: { text: 'Sent' },
				nativeFlowResponseMessage: { name: 'galaxy_message', paramsJson: v2ParamsJson, version: 3 },
				contextInfo
			}
		})
		expect(v2).toEqual({
			type: 'native_flow',
			name: 'galaxy_message',
			version: 3,
			paramsJson: v2ParamsJson,
			params: v2Params,
			id: undefined,
			text: 'Sent',
			quotedId: 'ORIG',
			quotedParticipant: '9@s.whatsapp.net',
			flowResponse: {
				flowId: '12345',
				flowName: 'signup',
				title: 'Sign up',
				fields: [
					{
						screenId: 'SCREEN_1',
						type: 'TextInput',
						name: 'full_name',
						label: 'Name',
						value: 'Ana',
						isSensitive: false
					},
					{
						screenId: 'SCREEN_1',
						type: 'TextInput',
						name: 'cpf',
						label: { text: 'CPF' },
						value: '123',
						isSensitive: true
					},
					{
						screenId: 'SCREEN_2',
						type: 'TextInput',
						name: 'full_name',
						label: '',
						value: 'Ana Silva',
						isSensitive: false
					}
				],
				answers: { full_name: 'Ana Silva', cpf: '123' }
			}
		})

		const v1ParamsJson = JSON.stringify({
			wa_flow_response_params: {
				flow_id: '67890',
				response_message: JSON.stringify({
					version: 1,
					response: [
						{
							id: 'STEP_1',
							components: [{ name: 'plan', type: 'RadioButtonsGroup', label: 'Plan', value: 'pro' }]
						}
					]
				})
			}
		})
		const v1 = getInteractiveResponse({
			interactiveResponseMessage: {
				body: { text: 'Done' },
				nativeFlowResponseMessage: { name: 'galaxy_message', paramsJson: v1ParamsJson, version: 1 }
			}
		})
		expect(v1).toMatchObject({
			type: 'native_flow',
			name: 'galaxy_message',
			text: 'Done',
			flowResponse: {
				flowId: '67890',
				flowName: '',
				title: '',
				fields: [
					{
						screenId: 'STEP_1',
						type: 'RadioButtonsGroup',
						name: 'plan',
						label: 'Plan',
						value: 'pro',
						isSensitive: false
					}
				],
				answers: { plan: 'pro' }
			}
		})

		// Non-wa_flow_response_params galaxy_message keeps existing shape with no flowResponse
		const plain = getInteractiveResponse({
			interactiveResponseMessage: {
				body: { text: 'OK' },
				nativeFlowResponseMessage: { name: 'galaxy_message', paramsJson: '{"flow_token":"t","choice":"a"}', version: 3 }
			}
		})
		expect(plain).toMatchObject({
			type: 'native_flow',
			name: 'galaxy_message',
			params: { flow_token: 't', choice: 'a' }
		})
		expect(plain?.type === 'native_flow' ? plain.flowResponse : 'wrong').toBeUndefined()
	})
})

describe('typed catalog and WhatsApp Flows buttons', () => {
	it('builds cta_catalog and catalog_message buttons and rejects LIDs', () => {
		const catalogAll = buildNativeFlowButton({
			type: 'cta_catalog',
			businessPhoneNumber: '+5511999999999'
		})
		expect(catalogAll).toEqual({
			name: 'cta_catalog',
			buttonParamsJson: JSON.stringify({ business_phone_number: '5511999999999' })
		})

		const catalogProduct = buildNativeFlowButton({
			type: 'cta_catalog',
			businessPhoneNumber: '5511999999999',
			productId: 'prod-42',
			text: 'View item'
		})
		expect(catalogProduct).toEqual({
			name: 'cta_catalog',
			buttonParamsJson: JSON.stringify({
				business_phone_number: '5511999999999',
				catalog_product_id: 'prod-42',
				display_text: 'View item'
			})
		})

		const catalogMsg = buildNativeFlowButton({
			type: 'catalog_message',
			businessPhoneNumber: '+5511999999999',
			thumbnailProductRetailerId: 'sku-9'
		})
		expect(catalogMsg).toEqual({
			name: 'catalog_message',
			buttonParamsJson: JSON.stringify({
				business_phone_number: '5511999999999',
				thumbnail_product_retailer_id: 'sku-9'
			})
		})

		for (const bad of ['123456789@lid', '123456789:0@hosted.lid', '5511999999999@s.whatsapp.net', '', 'abc']) {
			expect(() => buildNativeFlowButton({ type: 'cta_catalog', businessPhoneNumber: bad })).toThrow(Boom)
			expect(() => buildNativeFlowButton({ type: 'catalog_message', businessPhoneNumber: bad })).toThrow(Boom)
		}

		try {
			buildNativeFlowButton({ type: 'cta_catalog', businessPhoneNumber: '123456789@lid' })
			throw new Error('expected throw')
		} catch (err) {
			expect(err).toBeInstanceOf(Boom)
			expect((err as Boom).output.statusCode).toBe(400)
			expect((err as Boom).message).toMatch(/LID/i)
		}
	})

	it('builds galaxy_message buttons with defaults and optional fields, and keeps raw buttons working', () => {
		const defaults = buildNativeFlowButton({
			type: 'galaxy_message',
			text: 'Open flow',
			flowId: '987654321'
		})
		expect(defaults.name).toBe('galaxy_message')
		const parsedDefaults = JSON.parse(defaults.buttonParamsJson!) as Record<string, unknown>
		expect(parsedDefaults).toMatchObject({
			flow_cta: 'Open flow',
			flow_id: '987654321',
			flow_message_version: '3',
			flow_action: 'navigate'
		})
		expect(typeof parsedDefaults.flow_token).toBe('string')
		expect((parsedDefaults.flow_token as string).length).toBeGreaterThan(0)

		const full = buildNativeFlowButton({
			type: 'galaxy_message',
			text: 'Start',
			flowId: '12345',
			flowToken: 'tok-abc',
			flowMessageVersion: '4',
			flowAction: 'data_exchange',
			flowActionPayload: { screen: 'WELCOME', data: { tier: 'pro' } },
			mode: 'draft',
			flowName: 'onboarding',
			flowJson: { version: '6.0' },
			formType: 'template'
		})
		expect(full).toEqual({
			name: 'galaxy_message',
			buttonParamsJson: JSON.stringify({
				flow_cta: 'Start',
				flow_id: '12345',
				flow_token: 'tok-abc',
				flow_message_version: '4',
				flow_action: 'data_exchange',
				flow_action_payload: { screen: 'WELCOME', data: { tier: 'pro' } },
				mode: 'draft',
				flow_name: 'onboarding',
				flow_json: { version: '6.0' },
				form_type: 'template'
			})
		})

		// Invalid flowId / flowMessageVersion rejected with Boom 400
		expect(() => buildNativeFlowButton({ type: 'galaxy_message', text: 'Open', flowId: 'abc' })).toThrow(Boom)
		expect(() => buildNativeFlowButton({ type: 'galaxy_message', text: '   ', flowId: '123' })).toThrow(Boom)
		expect(() =>
			buildNativeFlowButton({ type: 'galaxy_message', text: 'Open', flowId: '123', flowMessageVersion: '2' })
		).toThrow(Boom)
		expect(() =>
			buildNativeFlowButton({ type: 'galaxy_message', text: 'Open', flowId: '123', flowMessageVersion: 'abc' })
		).toThrow(Boom)

		// Raw { name, params } button still works identically
		const raw = buildNativeFlowButton({
			name: 'galaxy_message',
			params: { flow_cta: 'Raw', flow_id: '111' }
		})
		expect(raw).toEqual({
			name: 'galaxy_message',
			buttonParamsJson: JSON.stringify({ flow_cta: 'Raw', flow_id: '111' })
		})

		// replyButtonsToInteractive return type keeps pre-PR button members assignable
		const converted = replyButtonsToInteractive({
			body: 'Choose',
			buttons: [{ id: 'one', text: 'One' }]
		})
		converted.nativeFlow.buttons.push(
			{ type: 'cta_url', text: 'Site', url: 'https://example.com' },
			{ name: 'quick_reply', params: { id: 'two', display_text: 'Two' } }
		)
		expect(converted.nativeFlow.buttons).toHaveLength(3)
	})
})
