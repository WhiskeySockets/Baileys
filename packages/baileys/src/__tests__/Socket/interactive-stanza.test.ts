import { jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import P from 'pino'
import { proto } from 'protococktail'
import type { AnyMessageContent } from '../../Types'
import { unpadRandomMax16 } from '../../Utils/generics'
import { type BinaryNode, getBinaryNodeChild, getBinaryNodeChildren } from '../../WABinary'

const me = '11111:1@s.whatsapp.net'
const peer = '22222:0@s.whatsapp.net'
const peerChat = '22222@s.whatsapp.net'
const group = '33333@g.us'
const sendNode = jest.fn<(node: BinaryNode) => Promise<void>>()
const creds: { me: { id: string }; platform?: string } = { me: { id: me } }
const registerConnectionEndHandler = jest.fn<(handler: () => void) => void>()
const registerSocketEndHandler = jest.fn<(handler: () => void) => void>()

jest.unstable_mockModule('../../Socket/newsletter', () => ({
	makeNewsletterSocket: () => ({
		authState: {
			creds,
			keys: {
				get: async (type: string, ids: string[]) =>
					type === 'tctoken'
						? Object.fromEntries(ids.map(id => [id, { senderTimestamp: Math.floor(Date.now() / 1000) }]))
						: {},
				set: async () => {}
			}
		},
		groupMetadata: async () => ({ addressingMode: 'pn', participants: [] }),
		signalRepository: {
			lidMapping: { getLIDForPN: async () => null },
			validateSession: async () => ({ exists: true }),
			encryptMessage: async ({ data }: { data: Uint8Array }) => ({ type: 'msg', ciphertext: data }),
			encryptGroupMessage: async ({ data }: { data: Uint8Array }) => ({ ciphertext: data })
		},
		serverProps: {},
		ev: new EventEmitter(),
		ws: new EventEmitter(),
		refreshMediaConn: async () => ({ auth: 'a', ttl: 60, hosts: [], fetchDate: new Date() }),
		registerSocketEndHandler,
		registerConnectionEndHandler,
		sendNode,
		messageSecretStore: { remember: jest.fn(), get: async () => undefined }
	})
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeMessagesRecvSocket } = await import('../../Socket/messages-recv')

describe('interactive message stanzas', () => {
	let sock: ReturnType<typeof makeMessagesRecvSocket>

	beforeEach(async () => {
		sendNode.mockResolvedValue(undefined)
		sock = makeMessagesRecvSocket({
			...DEFAULT_CONNECTION_CONFIG,
			emitOwnEvents: false,
			logger: P({ level: 'silent' })
		})
		await sock.userDevicesCache.set('11111@s.whatsapp.net', [])
	})

	afterEach(() => {
		for (const [cleanup] of registerSocketEndHandler.mock.calls) cleanup()
		jest.resetAllMocks()
		creds.platform = undefined
	})

	const send = async (jid: string, content: AnyMessageContent) => {
		const sending = sock.sendMessage(jid, content)
		// sendMessage waits for the server ack of each stanza
		const before = sendNode.mock.calls.length
		for (let i = 0; i < 100 && sendNode.mock.calls.length === before; i++) {
			await new Promise(resolve => setImmediate(resolve))
		}

		const node = sendNode.mock.calls.at(-1)?.[0]
		if (node) {
			sock.ws.emit('CB:ack,class:message', { tag: 'ack', attrs: { from: jid, id: node.attrs.id!, class: 'message' } })
		}

		await sending
		return node!
	}

	const encOf = (jid: string, node: BinaryNode) => {
		const container = jid === group ? node : getBinaryNodeChild(getBinaryNodeChild(node, 'participants'), 'to')
		const enc = getBinaryNodeChild(container, 'enc')
		if (!enc) {
			throw new Error(`no <enc> for ${jid}`)
		}

		return enc
	}

	const bizOf = (node: BinaryNode) => getBinaryNodeChildren(node, 'biz')

	const payloadsByJid = (node: BinaryNode) => {
		const map = new Map<string, proto.Message>()
		const participants = getBinaryNodeChild(node, 'participants')
		for (const to of getBinaryNodeChildren(participants, 'to')) {
			const enc = getBinaryNodeChild(to, 'enc')
			if (to.attrs.jid && enc?.content instanceof Uint8Array) {
				map.set(to.attrs.jid, proto.Message.decode(unpadRandomMax16(enc.content)))
			}
		}

		return map
	}

	it.each([peer, group])('sends a native flow message to %s as text with the interactive biz node', async jid => {
		const node = await send(jid, {
			interactive: {
				body: 'Pick',
				nativeFlow: { buttons: [{ type: 'quick_reply', id: 'a', text: 'A' }] }
			}
		})

		expect(node.attrs.type).toBe('text')
		expect(encOf(jid, node).attrs.mediatype).toBeUndefined()
		expect(bizOf(node)).toEqual([
			{
				tag: 'biz',
				attrs: {},
				content: [
					{
						tag: 'interactive',
						attrs: { type: 'native_flow', v: '1' },
						content: [{ tag: 'native_flow', attrs: { v: '9', name: 'mixed' } }]
					}
				]
			}
		])
	})

	it('sends a list as media with mediatype list and the list biz node', async () => {
		const node = await send(peer, {
			list: { body: 'Choose', buttonText: 'Open', sections: [{ rows: [{ id: 'r', title: 'R' }] }] }
		})

		expect(node.attrs.type).toBe('media')
		expect(encOf(peer, node).attrs.mediatype).toBe('list')
		expect(bizOf(node)).toEqual([
			{ tag: 'biz', attrs: {}, content: [{ tag: 'list', attrs: { type: 'product_list', v: '2' } }] }
		])
	})

	it('sends reply buttons as a native flow message with the quick_reply biz node', async () => {
		const node = await send(peer, { replyButtons: { body: 'Go?', buttons: [{ id: 'y', text: 'Yes' }] } })

		expect(node.attrs.type).toBe('text')
		expect(encOf(peer, node).attrs.mediatype).toBeUndefined()
		expect(bizOf(node)).toEqual([
			{
				tag: 'biz',
				attrs: {},
				content: [
					{
						tag: 'interactive',
						attrs: { type: 'native_flow', v: '1' },
						content: [{ tag: 'native_flow', attrs: { v: '9', name: 'mixed' } }]
					}
				]
			}
		])
	})

	it('names badly grouped buttons mixed', async () => {
		const node = await send(peer, {
			interactive: {
				body: 'Pick',
				nativeFlow: {
					buttons: [
						{ type: 'cta_url', text: 'Open', url: 'https://example.com' },
						{ type: 'quick_reply', id: 'a', text: 'A' }
					]
				}
			}
		})

		const nativeFlow = getBinaryNodeChild(getBinaryNodeChild(bizOf(node)[0], 'interactive'), 'native_flow')
		expect(nativeFlow?.attrs).toEqual({ v: '9', name: 'mixed' })
	})

	it.each(['iphone', 'android', 'smba', 'smbi'])(
		'hybrid-patches cta_copy with documentWithCaptionMessage for phones and unwrapped for linked devices from a %s account',
		async platform => {
			creds.platform = platform
			await sock.userDevicesCache.set('11111@s.whatsapp.net', [
				{ user: '11111', server: 's.whatsapp.net', device: 0 },
				{ user: '11111', server: 's.whatsapp.net', device: 2 }
			])
			await sock.userDevicesCache.set('22222@s.whatsapp.net', [
				{ user: '22222', server: 's.whatsapp.net', device: 0 },
				{ user: '22222', server: 's.whatsapp.net', device: 50 }
			])

			const node = await send(peerChat, {
				interactive: { body: 'Code', nativeFlow: { buttons: [{ type: 'cta_copy', text: 'Copy', code: 'A1' }] } }
			})

			expect(node.attrs.type).toBe('text')
			expect(encOf(peerChat, node).attrs.mediatype).toBeUndefined()
			const nativeFlow = getBinaryNodeChild(getBinaryNodeChild(bizOf(node)[0], 'interactive'), 'native_flow')
			expect(nativeFlow?.attrs).toEqual({ v: '9', name: 'mixed' })

			const payloads = payloadsByJid(node)
			expect(
				JSON.parse(
					payloads.get('22222@s.whatsapp.net')?.interactiveMessage?.nativeFlowMessage?.messageParamsJson ?? '{}'
				)
			).toEqual({
				limited_time_offer: { text: 'Copy', url: '', copy_code: 'A1' }
			})
			expect(payloads.get('22222@s.whatsapp.net')?.interactiveMessage?.nativeFlowMessage?.buttons).toEqual([])
			expect(payloads.get('22222@s.whatsapp.net')?.buttonsMessage).toBeNull()
			expect(payloads.get('22222:50@s.whatsapp.net')?.interactiveMessage?.body?.text).toBe('Code')
			expect(payloads.get('22222:50@s.whatsapp.net')?.interactiveMessage?.nativeFlowMessage?.buttons?.[0]?.name).toBe(
				'cta_copy'
			)
			expect(payloads.get('22222:50@s.whatsapp.net')?.documentWithCaptionMessage).toBeNull()
			expect(payloads.get('22222:50@s.whatsapp.net')?.buttonsMessage).toBeNull()

			expect(
				JSON.parse(
					payloads.get('11111@s.whatsapp.net')?.deviceSentMessage?.message?.interactiveMessage?.nativeFlowMessage
						?.messageParamsJson ?? '{}'
				)
			).toEqual({
				limited_time_offer: { text: 'Copy', url: '', copy_code: 'A1' }
			})
			expect(payloads.get('11111:2@s.whatsapp.net')?.deviceSentMessage?.message?.interactiveMessage?.body?.text).toBe(
				'Code'
			)
		}
	)

	it('hybrid-patches multi-button cta_copy with documentWithCaptionMessage for phones and unwrapped for linked devices', async () => {
		await sock.userDevicesCache.set('22222@s.whatsapp.net', [
			{ user: '22222', server: 's.whatsapp.net', device: 0 },
			{ user: '22222', server: 's.whatsapp.net', device: 50 }
		])

		const node = await send(peerChat, {
			interactive: {
				body: 'Code + link',
				nativeFlow: {
					buttons: [
						{ type: 'cta_copy', text: 'Copy', code: 'A1' },
						{ type: 'cta_url', text: 'Open', url: 'https://example.com' }
					]
				}
			}
		})

		const payloads = payloadsByJid(node)
		expect(
			JSON.parse(payloads.get('22222@s.whatsapp.net')?.interactiveMessage?.nativeFlowMessage?.messageParamsJson ?? '{}')
		).toEqual({
			limited_time_offer: { text: 'Copy', url: '', copy_code: 'A1' }
		})
		expect(payloads.get('22222@s.whatsapp.net')?.interactiveMessage?.nativeFlowMessage?.buttons?.[0]?.name).toBe(
			'cta_url'
		)
		expect(payloads.get('22222:50@s.whatsapp.net')?.interactiveMessage?.body?.text).toBe('Code + link')
		expect(payloads.get('22222:50@s.whatsapp.net')?.documentWithCaptionMessage).toBeNull()
	})

	it('removes every cta_copy button when patching for phones, keeping extra codes in the body', async () => {
		await sock.userDevicesCache.set('22222@s.whatsapp.net', [
			{ user: '22222', server: 's.whatsapp.net', device: 0 },
			{ user: '22222', server: 's.whatsapp.net', device: 50 }
		])

		const node = await send(peerChat, {
			interactive: {
				body: 'Codes',
				nativeFlow: {
					buttons: [
						{ type: 'cta_copy', text: 'Copy A', code: 'A1' },
						{ type: 'cta_copy', text: 'Copy B', code: 'B2' },
						{ type: 'cta_url', text: 'Open', url: 'https://example.com' }
					]
				}
			}
		})

		const payloads = payloadsByJid(node)
		const phone = payloads.get('22222@s.whatsapp.net')?.interactiveMessage
		expect(JSON.parse(phone?.nativeFlowMessage?.messageParamsJson ?? '{}')).toEqual({
			limited_time_offer: { text: 'Copy A', url: '', copy_code: 'A1' }
		})
		expect(phone?.nativeFlowMessage?.buttons?.map(button => button.name)).toEqual(['cta_url'])
		expect(phone?.body?.text).toBe('Codes\n\nCopy B: B2')

		const linked = payloads.get('22222:50@s.whatsapp.net')?.interactiveMessage
		expect(linked?.body?.text).toBe('Codes')
		expect(linked?.nativeFlowMessage?.buttons?.map(button => button.name)).toEqual([
			'cta_copy',
			'cta_copy',
			'cta_url'
		])
	})

	it('applies the same per-device cta_copy patch on 1:1 retry resends', async () => {
		const message: proto.IMessage = {
			interactiveMessage: {
				body: { text: 'Retry code' },
				nativeFlowMessage: {
					messageVersion: 1,
					buttons: [{ name: 'cta_copy', buttonParamsJson: JSON.stringify({ display_text: 'Copy', copy_code: 'R1' }) }]
				}
			}
		}

		await sock.relayMessage(peerChat, message, {
			messageId: 'RETRY_PHONE',
			participant: { jid: '22222@s.whatsapp.net', count: 1 }
		})
		const phoneStanza = sendNode.mock.calls.at(-1)![0]
		const phoneEnc = getBinaryNodeChild(phoneStanza, 'enc')!.content as Uint8Array
		expect(
			JSON.parse(
				proto.Message.decode(unpadRandomMax16(phoneEnc)).interactiveMessage?.nativeFlowMessage?.messageParamsJson ??
					'{}'
			)
		).toEqual({
			limited_time_offer: { text: 'Copy', url: '', copy_code: 'R1' }
		})

		await sock.relayMessage(peerChat, message, {
			messageId: 'RETRY_WEB',
			participant: { jid: '22222:50@s.whatsapp.net', count: 1 }
		})
		const webStanza = sendNode.mock.calls.at(-1)![0]
		const webEnc = getBinaryNodeChild(webStanza, 'enc')!.content as Uint8Array
		expect(proto.Message.decode(unpadRandomMax16(webEnc)).interactiveMessage?.body?.text).toBe('Retry code')
	})

	it('sends copyButtonFormat wrapped as documentWithCaptionMessage to every device', async () => {
		await sock.userDevicesCache.set('22222@s.whatsapp.net', [
			{ user: '22222', server: 's.whatsapp.net', device: 0 },
			{ user: '22222', server: 's.whatsapp.net', device: 50 }
		])

		const node = await send(peerChat, {
			interactive: {
				body: 'Code',
				nativeFlow: { buttons: [{ type: 'cta_copy', text: 'Copy', code: 'A1' }], copyButtonFormat: 'wrapped' }
			}
		})

		expect(node.attrs.type).toBe('text')
		expect(encOf(peerChat, node).attrs.mediatype).toBeUndefined()
		const nativeFlow = getBinaryNodeChild(getBinaryNodeChild(bizOf(node)[0], 'interactive'), 'native_flow')
		expect(nativeFlow?.attrs).toEqual({ v: '9', name: 'mixed' })

		const payloads = payloadsByJid(node)
		expect(
			payloads.get('22222@s.whatsapp.net')?.documentWithCaptionMessage?.message?.interactiveMessage?.body?.text
		).toBe('Code')
		expect(
			payloads.get('22222:50@s.whatsapp.net')?.documentWithCaptionMessage?.message?.interactiveMessage?.body?.text
		).toBe('Code')
	})

	it('respects copyButtonFormat interactive and skips per-device patching', async () => {
		await sock.userDevicesCache.set('22222@s.whatsapp.net', [
			{ user: '22222', server: 's.whatsapp.net', device: 0 },
			{ user: '22222', server: 's.whatsapp.net', device: 50 }
		])

		const node = await send(peerChat, {
			interactive: {
				body: 'Code',
				nativeFlow: { buttons: [{ type: 'cta_copy', text: 'Copy', code: 'A1' }], copyButtonFormat: 'interactive' }
			}
		})

		const payloads = payloadsByJid(node)
		expect(payloads.get('22222@s.whatsapp.net')?.interactiveMessage?.body?.text).toBe('Code')
		expect(payloads.get('22222@s.whatsapp.net')?.buttonsMessage).toBeNull()
		expect(payloads.get('22222:50@s.whatsapp.net')?.interactiveMessage?.body?.text).toBe('Code')
	})

	it('respects a custom per-recipient patchMessageBeforeSending override', async () => {
		const customSock = makeMessagesRecvSocket({
			...DEFAULT_CONNECTION_CONFIG,
			emitOwnEvents: false,
			logger: P({ level: 'silent' }),
			patchMessageBeforeSending: (msg, jids) => (jids ? jids.map(recipientJid => ({ ...msg, recipientJid })) : msg)
		})
		await customSock.userDevicesCache.set('11111@s.whatsapp.net', [])
		await customSock.userDevicesCache.set('22222@s.whatsapp.net', [
			{ user: '22222', server: 's.whatsapp.net', device: 0 },
			{ user: '22222', server: 's.whatsapp.net', device: 50 }
		])

		const sending = customSock.sendMessage(peerChat, {
			interactive: { body: 'Custom', nativeFlow: { buttons: [{ type: 'cta_copy', text: 'Copy', code: 'C1' }] } }
		})
		for (let i = 0; i < 100 && !sendNode.mock.calls.length; i++) {
			await new Promise(resolve => setImmediate(resolve))
		}

		const node = sendNode.mock.calls.at(-1)![0]
		customSock.ws.emit('CB:ack,class:message', {
			tag: 'ack',
			attrs: { from: peerChat, id: node.attrs.id!, class: 'message' }
		})
		await sending

		const payloads = payloadsByJid(node)
		expect(payloads.get('22222@s.whatsapp.net')?.interactiveMessage?.body?.text).toBe('Custom')
		expect(payloads.get('22222@s.whatsapp.net')?.buttonsMessage).toBeNull()
		expect(payloads.get('22222:50@s.whatsapp.net')?.interactiveMessage?.body?.text).toBe('Custom')

		const content = payloads.get('22222@s.whatsapp.net')!
		await customSock.relayMessage(peerChat, content, {
			messageId: 'RETRY_CUSTOM',
			participant: { jid: '22222@s.whatsapp.net', count: 1 }
		})
		const resend = getBinaryNodeChild(sendNode.mock.calls.at(-1)![0], 'enc')!.content as Uint8Array
		expect(proto.Message.decode(unpadRandomMax16(resend)).interactiveMessage?.body?.text).toBe('Custom')
	})

	it('sends unwrapped interactiveMessage for cta_copy in groups', async () => {
		const node = await send(group, {
			interactive: { body: 'Group code', nativeFlow: { buttons: [{ type: 'cta_copy', text: 'Copy', code: 'G1' }] } }
		})

		const enc = encOf(group, node).content as Uint8Array
		expect(proto.Message.decode(unpadRandomMax16(enc)).interactiveMessage?.body?.text).toBe('Group code')
		const nativeFlow = getBinaryNodeChild(getBinaryNodeChild(bizOf(node)[0], 'interactive'), 'native_flow')
		expect(nativeFlow?.attrs).toEqual({ v: '9', name: 'mixed' })
	})

	it('adds no biz node to a template, which only the Business API can send', async () => {
		const node = await send(peer, {
			template: { body: 'Hi', buttons: [{ type: 'quick_reply', id: 'a', text: 'A' }] }
		})

		expect(bizOf(node)).toEqual([])
	})

	it('tags a native flow response with mediatype and native_flow_name and adds no biz node', async () => {
		const node = await send(peer, { nativeFlowResponse: { name: 'galaxy_message', params: { a: 1 } } })

		expect(node.attrs.type).toBe('media')
		expect(encOf(peer, node).attrs).toMatchObject({
			mediatype: 'native_flow_response',
			native_flow_name: 'galaxy_message'
		})
		expect(bizOf(node)).toEqual([])
	})

	it('adds nothing to plain text or replies', async () => {
		const text = await send(peer, { text: 'hello' })
		expect(bizOf(text)).toEqual([])
		expect(encOf(peer, text).attrs.native_flow_name).toBeUndefined()

		const reply = await send(peer, { buttonReply: { id: 'a', displayText: 'A', index: 0 }, type: 'template' })
		expect(reply.attrs.type).toBe('text')
		expect(bizOf(reply)).toEqual([])
	})
})
