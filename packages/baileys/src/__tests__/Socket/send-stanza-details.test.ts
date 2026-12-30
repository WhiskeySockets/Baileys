import { jest } from '@jest/globals'
import { createHmac } from 'node:crypto'
import { EventEmitter } from 'node:events'
import P from 'pino'
import { proto } from 'protococktail'
import type {
	AnyMessageContent,
	CommentOptions,
	GroupMetadata,
	MessageUpsertType,
	MiscMessageGenerationOptions,
	NativeFlowButton,
	NativeFlowOptions,
	SocketConfig,
	WAMessage,
	WAMessageKey
} from '../../Types'
import { WAMessageAddressingMode } from '../../Types'
import { makeEventBuffer } from '../../Utils/event-buffer'
import { unpadRandomMax16 } from '../../Utils/generics'
import { makeKeyedMutex } from '../../Utils/make-mutex'
import { decryptMessageAddon } from '../../Utils/message-addon'
import { getReportingTokenContent, getReportingTokenKey } from '../../Utils/reporting-utils'
import { type BinaryNode, getBinaryNodeChild, getBinaryNodeChildren, jidDecode } from '../../WABinary'

const me = '11111:1@s.whatsapp.net'
const meLid = '99999:1@lid'
const peerChat = '22222@s.whatsapp.net'
const group = '33333@g.us'
const sendNode = jest.fn<(node: BinaryNode) => Promise<void>>()
/** Secrets of earlier messages, by message ID */
const stored = new Map<string, { messageSecret: Uint8Array }>()
const remember = jest.fn<(key: WAMessageKey, message: proto.IMessage) => void>()
/** What the server says about any group */
let serverGroup: Partial<GroupMetadata>
const upsertMessage = jest.fn<(message: WAMessage, type: MessageUpsertType) => Promise<void>>()
const registerSocketEndHandler = jest.fn<(handler: () => void) => void>()
const registerConnectionEndHandler = jest.fn<(handler: () => void) => void>()

jest.unstable_mockModule('../../Socket/newsletter', () => ({
	makeNewsletterSocket: () => ({
		authState: {
			creds: { me: { id: me, lid: meLid } },
			keys: {
				get: async (type: string, ids: string[]) =>
					type === 'tctoken'
						? Object.fromEntries(ids.map(id => [id, { senderTimestamp: Math.floor(Date.now() / 1000) }]))
						: {},
				set: async () => {},
				transaction: async (work: () => Promise<unknown>) => work()
			}
		},
		groupMetadata: async () => serverGroup,
		signalRepository: {
			lidMapping: { getLIDForPN: async () => null, getPNForLID: async () => null },
			validateSession: async () => ({ exists: true }),
			getSessionInfo: async () => undefined,
			jidToSignalProtocolAddress: (jid: string) => jid,
			encryptMessage: async ({ data }: { data: Uint8Array }) => ({ type: 'msg', ciphertext: data }),
			encryptGroupMessage: async ({ data }: { data: Uint8Array }) => ({ ciphertext: data })
		},
		serverProps: {},
		ev: makeEventBuffer(P({ level: 'silent' })),
		ws: new EventEmitter(),
		refreshMediaConn: async () => ({ auth: 'a', ttl: 60, hosts: [], fetchDate: new Date() }),
		messageMutex: makeKeyedMutex(),
		receiptMutex: makeKeyedMutex(),
		notificationMutex: makeKeyedMutex(),
		learnUsernames: () => {},
		upsertMessage,
		onUnexpectedError: (err: Error) => {
			throw err
		},
		registerSocketEndHandler,
		registerConnectionEndHandler,
		sendNode,
		messageSecretStore: {
			remember,
			forget: jest.fn(),
			get: async (key: WAMessageKey) => stored.get(key.id!),
			finish: async () => {}
		}
	})
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeMessagesRecvSocket } = await import('../../Socket/messages-recv')

describe('details of the sent stanza', () => {
	let sock: ReturnType<typeof makeMessagesRecvSocket>

	const makeSock = async (config: Partial<SocketConfig> = {}) => {
		sendNode.mockResolvedValue(undefined)
		sock = makeMessagesRecvSocket({
			...DEFAULT_CONNECTION_CONFIG,
			emitOwnEvents: false,
			...config,
			logger: P({ level: process.env.L ?? 'silent' })
		})
		await sock.userDevicesCache.set('11111@s.whatsapp.net', [])
		await sock.userDevicesCache.set('99999@lid', [])
		await sock.userDevicesCache.set(peerChat, [{ user: '22222', server: 's.whatsapp.net', device: 0 }])
		await sock.userDevicesCache.set('11111@lid', [{ user: '11111', server: 'lid', device: 0 }])
	}

	beforeEach(() => {
		serverGroup = { addressingMode: WAMessageAddressingMode.PN, participants: [] }
		return makeSock()
	})

	afterEach(() => {
		for (const [cleanup] of registerConnectionEndHandler.mock.calls) cleanup()
		for (const [cleanup] of registerSocketEndHandler.mock.calls) cleanup()
		jest.resetAllMocks()
		stored.clear()
	})

	const send = async (jid: string, content: AnyMessageContent, options?: MiscMessageGenerationOptions) => {
		const before = sendNode.mock.calls.length
		const sending = sock.sendMessage(jid, content, options)
		let failed = false
		sending.catch(() => (failed = true))
		for (let i = 0; i < 100 && !failed && sendNode.mock.calls.length === before; i++) {
			await new Promise(resolve => setImmediate(resolve))
		}

		const node = sendNode.mock.calls.at(-1)?.[0]
		if (node) {
			sock.ws.emit('CB:ack,class:message', { tag: 'ack', attrs: { from: jid, id: node.attrs.id!, class: 'message' } })
		}

		const message = await sending
		return { node: node!, message: message! }
	}

	/** What the first recipient of a stanza decrypts */
	const contentOf = (node: BinaryNode | undefined) => {
		const to = getBinaryNodeChild(getBinaryNodeChild(node, 'participants'), 'to')
		const enc = getBinaryNodeChild(node, 'enc') ?? getBinaryNodeChild(to, 'enc')
		return proto.Message.decode(unpadRandomMax16(enc!.content as Uint8Array))
	}

	/** A device asks for a message again; resolves with the stanza of the resend */
	const requestAgain = async (jid: string, id: string, participant?: string, recipient?: string) => {
		const before = sendNode.mock.calls.length
		// only members get a group message again
		if (participant) serverGroup.participants = [{ id: participant }]
		sock.ws.emit('CB:receipt', {
			tag: 'receipt',
			attrs: {
				id,
				from: jid,
				type: 'retry',
				t: '1700000000',
				...(participant && { participant }),
				...(recipient && { recipient })
			},
			content: [
				{ tag: 'retry', attrs: { count: '1', id, t: '1700000000', v: '1' } },
				{ tag: 'registration', attrs: {}, content: Buffer.from([0, 0, 0, 1]) }
			]
		})
		const resend = () => sendNode.mock.calls.slice(before).find(([node]) => node.tag === 'message')?.[0]
		for (let i = 0; i < 500 && !resend(); i++) {
			await new Promise(resolve => setImmediate(resolve))
		}

		return resend()
	}

	describe('raw messages and send overrides', () => {
		const key = { remoteJid: group, id: 'ORIGINAL', fromMe: true }
		const poll = { name: 'Lunch?', values: ['Now', 'Later'] }
		const interactive: AnyMessageContent = {
			interactive: { body: 'Hi', nativeFlow: { buttons: [{ type: 'quick_reply', id: 'a', text: 'Yes' }] } }
		}

		it.each<[string, AnyMessageContent, string]>([
			['poll', { poll }, 'meta'],
			['quiz', { poll: { ...poll, correctAnswer: 'Now' } }, 'meta'],
			['event', { event: { name: 'Lunch', startDate: new Date(Date.now() + 3600000) } }, 'meta'],
			['buttons', interactive, 'biz']
		])('derives the same %s node from the protobuf, including on retry', async (_, friendly, tag) => {
			const original = await send(group, friendly)
			const raw = { ...original.message.message }
			delete raw.messageContextInfo
			const { node, message } = await send(group, { raw })
			const expected = getBinaryNodeChildren(original.node, tag)
			expect(expected).toHaveLength(1)
			expect(getBinaryNodeChildren(node, tag)).toEqual(expected)
			expect(node.attrs.type).toBe(original.node.attrs.type)
			if (tag === 'meta') expect(message.message?.messageContextInfo?.messageSecret).toHaveLength(32)
			const retry = await requestAgain(group, node.attrs.id!, peerChat)
			expect(getBinaryNodeChildren(retry, tag)).toEqual(expected)
		})

		it.each<[string, AnyMessageContent, string]>([
			['revoke', { delete: key }, '7'],
			['admin revoke', { delete: { ...key, fromMe: false, participant: peerChat } }, '8'],
			['edit', { text: 'new', edit: key }, '1'],
			['pin', { pin: key, type: proto.PinInChat.Type.PIN_FOR_ALL }, '2'],
			['undo keep', { unkeep: key }, '7']
		])('matches the %s attribute on the first send and retry', async (_, friendly, edit) => {
			const original = await send(group, friendly)
			const { node } = await send(group, { raw: original.message.message! })
			expect(original.node.attrs.edit).toBe(edit)
			expect(node.attrs.edit).toBe(original.node.attrs.edit)
			expect((await requestAgain(group, node.attrs.id!, peerChat))?.attrs.edit).toBe(edit)
		})

		it('marks an event edit on the first send and retry', async () => {
			const secretEncryptedMessage = {
				targetMessageKey: key,
				encPayload: Buffer.alloc(16),
				encIv: Buffer.alloc(12),
				secretEncType: proto.Message.SecretEncryptedMessage.SecretEncType.EVENT_EDIT
			}
			const { node } = await send(group, { raw: { secretEncryptedMessage } })
			expect(node.attrs.edit).toBe('1')
			expect((await requestAgain(group, node.attrs.id!, peerChat))?.attrs.edit).toBe('1')
		})

		// WA Web gives an interactive message type="text" and no mediatype, whatever its header holds
		// (WAWebE2EProtoUtils.typeAttributeFromProtobuf, WAWebBackendJobsCommon.mediaTypeFromProtobuf). Its <biz> names
		// the flow of the first button (WAWebE2EProtoUtils.getBizNativeFlowName); `mixed` is what Baileys always sends.
		it.each<[string, proto.Message.InteractiveMessage.IHeader]>([
			['no media', { title: 'Hi' }],
			['an image', { imageMessage: { directPath: '/image' } }],
			['a video', { videoMessage: { directPath: '/video' } }],
			['a document', { documentMessage: { directPath: '/document' } }],
			['a location', { locationMessage: { degreesLatitude: 1, degreesLongitude: 2 } }],
			['a product', { productMessage: { product: { productImage: { directPath: '/image' } } } }],
			['a thumbnail', { jpegThumbnail: Buffer.from('abc') }]
		])('sends a header with %s as text, with the usual biz node', async (_, header) => {
			const buttons = [{ name: 'quick_reply', buttonParamsJson: '{"display_text":"Yes","id":"a"}' }]
			const native = { nativeFlowMessage: { buttons, messageVersion: 1 } }
			const usual = await send(peerChat, interactive)
			const biz = getBinaryNodeChildren(usual.node, 'biz')
			expect(biz).toHaveLength(1)
			for (const content of [{ header, ...native }, { carouselMessage: { cards: [{ header, ...native }] } }]) {
				const { node } = await send(peerChat, { raw: { interactiveMessage: content } })
				for (const stanza of [node, await requestAgain(peerChat, node.attrs.id!)]) {
					expect(stanza?.attrs.type).toBe('text')
					const to = getBinaryNodeChild(getBinaryNodeChild(stanza, 'participants'), 'to')
					const enc = getBinaryNodeChild(stanza, 'enc') ?? getBinaryNodeChild(to, 'enc')
					expect(enc?.attrs).not.toHaveProperty('mediatype')
					expect(getBinaryNodeChildren(stanza, 'biz')).toEqual(biz)
				}

				const sent = contentOf(node).interactiveMessage
				const sentHeader = (sent?.carouselMessage?.cards?.[0] ?? sent)?.header
				const { Header } = proto.Message.InteractiveMessage
				const plain = (value: proto.Message.InteractiveMessage.IHeader) =>
					Header.toObject(Header.fromObject(value), { bytes: String })
				expect(plain(sentHeader!)).toMatchObject(plain(header))
				const hasMedia = !header.title && !header.jpegThumbnail
				expect(!!sentHeader?.hasMediaAttachment).toBe(hasMedia)
			}
		})

		it('merges meta once and replaces biz without changing the supplied nodes', async () => {
			const biz = { tag: 'biz', attrs: { custom: '1' } }
			const extra = { tag: 'extra', attrs: {} }
			const options: MiscMessageGenerationOptions = {
				additionalAttributes: { type: 'other', edit: '3' },
				additionalNodes: [biz, { tag: 'meta', attrs: { polltype: 'custom' } }, extra, { ...extra }]
			}
			const before = structuredClone(options)
			const { node } = await send(peerChat, interactive, options)
			expect(getBinaryNodeChildren(node, 'biz')).toEqual([biz])
			expect(getBinaryNodeChildren(node, 'extra')).toHaveLength(2)
			const posted = await send(
				group,
				{ raw: { pollCreationMessage: { name: 'Lunch' } } },
				{ ...options, groupStatus: true }
			)
			expect(posted.message.message?.groupStatusMessageV2).toBeTruthy()
			expect(getBinaryNodeChildren(posted.node, 'meta')).toEqual([
				{ tag: 'meta', attrs: { polltype: 'custom', is_group_status: 'true' } }
			])
			expect(posted.node.attrs).toMatchObject({ type: 'other', edit: '3' })
			expect(options).toEqual(before)
		})

		it.each([
			'id',
			'to',
			'participant',
			'recipient',
			'recipient_pn',
			'recipient_lid',
			'peer_recipient_pn',
			'peer_recipient_lid',
			'peer_recipient_username',
			'addressing_mode',
			'phash',
			'device_fanout',
			'category'
		])('rejects the reserved %s attribute before sending', async name => {
			await expect(
				sock.sendMessage(peerChat, { text: 'hi' }, { additionalAttributes: { [name]: 'x' } })
			).rejects.toMatchObject({ output: { statusCode: 400 } })
			expect(sendNode).not.toHaveBeenCalled()
		})

		it.each([
			['participant', group, group, peerChat, undefined, peerChat],
			['recipient', peerChat, '11111:2@s.whatsapp.net', undefined, peerChat, peerChat]
		])('keeps its own %s on a resend', async (name, chat, from, participant, recipient, expected) => {
			const other = '44444@s.whatsapp.net'
			const resend = async (additionalAttributes: Record<string, string>, messageId: string) => {
				await send(chat, { text: 'hi' }, { additionalAttributes, messageId })
				return requestAgain(from, messageId, participant, recipient)
			}

			const allowed = await resend({ custom: '1' }, 'ALLOWED')
			expect(allowed?.attrs).toMatchObject({ to: from, [name]: expected, custom: '1' })
			// undefined when the send itself was refused
			const replaced = await resend({ [name]: other }, 'REPLACED').catch(() => undefined)
			expect(replaced?.attrs[name]).not.toBe(other)
			expect(replaced).toBeUndefined()
		})

		it('keeps the title and copy button of a product header for phones, linked devices and resends', async () => {
			const linked = '22222:2@s.whatsapp.net'
			await sock.userDevicesCache.set(
				peerChat,
				[0, 2].map(device => ({ user: '22222', server: 's.whatsapp.net', device }))
			)
			const buttons = [{ name: 'cta_copy', buttonParamsJson: '{"display_text":"Copy","copy_code":"SAVE"}' }]
			const raw = {
				interactiveMessage: {
					header: { title: 'Shoes', productMessage: { product: { productId: '1' } } },
					nativeFlowMessage: { buttons, messageVersion: 1 }
				}
			}
			for (const [index, device] of [peerChat, linked].entries()) {
				const { node } = await send(peerChat, { raw })
				const first = getBinaryNodeChildren(getBinaryNodeChild(node, 'participants'), 'to')[index]
				expect(first?.attrs.jid).toBe(device)
				for (const stanza of [first, await requestAgain(peerChat, node.attrs.id!, device)]) {
					const message = contentOf(stanza)
					expect(!!message.documentWithCaptionMessage).toBe(device === peerChat)
					const { interactiveMessage } = message.documentWithCaptionMessage?.message ?? message
					expect(interactiveMessage?.header).toMatchObject({
						title: 'Shoes',
						hasMediaAttachment: true,
						productMessage: { product: { productId: '1' } }
					})
					expect(interactiveMessage?.nativeFlowMessage).toMatchObject({ buttons })
					expect(interactiveMessage?.nativeFlowMessage?.messageParamsJson).toBeFalsy()
				}
			}
		})

		it.each([group, peerChat])('composes hooks for %s and remembers the overrides for retries', async jid => {
			await makeSock({ patchMessageBeforeSending: msg => ({ ...msg, conversation: msg.conversation + ' socket' }) })
			const { node, message } = await send(
				jid,
				{ raw: { conversation: 'start' } },
				{
					patchMessageBeforeSending: msg => {
						msg.conversation += ' send'
						return msg
					},
					additionalAttributes: { custom: '1' },
					additionalNodes: [{ tag: 'meta', attrs: { foo: 'bar' } }]
				}
			)
			expect(message.message?.conversation).toBe('start')
			for (const stanza of [node, await requestAgain(jid, node.attrs.id!, jid === group ? peerChat : undefined)]) {
				expect(contentOf(stanza).conversation).toBe('start socket send')
				expect(stanza?.attrs.custom).toBe('1')
				expect(getBinaryNodeChild(stanza, 'meta')?.attrs).toEqual({ foo: 'bar' })
			}
		})

		it('keeps only devices selected by both hooks', async () => {
			await makeSock({
				patchMessageBeforeSending: (msg, jids) =>
					(jids ?? [])
						.filter(jid => jidDecode(jid)?.device !== 2)
						.map(recipientJid => ({
							...msg,
							conversation: 'socket ' + recipientJid,
							recipientJid
						}))
			})
			await sock.userDevicesCache.set(
				peerChat,
				[0, 2, 3].map(device => ({ user: '22222', server: 's.whatsapp.net', device }))
			)
			const { node } = await send(
				peerChat,
				{ text: 'hi' },
				{
					patchMessageBeforeSending: (msg, jids) =>
						(jids ?? [])
							.filter(jid => jidDecode(jid)?.device !== 3)
							.map(recipientJid => ({
								...msg,
								conversation: msg.conversation + ' send',
								recipientJid
							}))
				}
			)
			expect(getBinaryNodeChildren(getBinaryNodeChild(node, 'participants'), 'to').map(to => to.attrs.jid)).toEqual([
				peerChat
			])
			expect(contentOf(node).conversation).toBe('socket ' + peerChat + ' send')
		})

		it('keeps changes made in place separate for every recipient picked by the socket', async () => {
			await makeSock({
				patchMessageBeforeSending: (msg, jids) => (jids ?? []).map(recipientJid => ({ ...msg, recipientJid }))
			})
			await sock.userDevicesCache.set(
				peerChat,
				[0, 2].map(device => ({ user: '22222', server: 's.whatsapp.net', device }))
			)
			const { node } = await send(
				peerChat,
				{ text: 'Hi' },
				{
					patchMessageBeforeSending: (msg, jids) => {
						if (msg.extendedTextMessage) msg.extendedTextMessage.text += ' ' + jids?.[0]
						return msg
					}
				}
			)
			const devices = getBinaryNodeChildren(getBinaryNodeChild(node, 'participants'), 'to')
			expect(devices).toHaveLength(2)
			for (const device of devices) expect(contentOf(device).extendedTextMessage?.text).toBe('Hi ' + device.attrs.jid)
		})

		it('does not allow an extra node to replace the transport payload', async () => {
			await expect(
				sock.sendMessage(peerChat, { text: 'hi' }, { additionalNodes: [{ tag: 'enc', attrs: {} }] })
			).rejects.toMatchObject({ output: { statusCode: 400 } })
			expect(sendNode).not.toHaveBeenCalled()
		})

		it('uses just the socket hook for a message restored by getMessage after eviction', async () => {
			await makeSock({
				recentMessageCache: { maxMessages: 1 },
				getMessage: async () => ({ conversation: 'restored' }),
				patchMessageBeforeSending: msg => ({ conversation: msg.conversation + ' socket' })
			})
			const { node } = await send(
				peerChat,
				{ raw: { conversation: 'first' } },
				{
					patchMessageBeforeSending: () => ({ conversation: 'changed' }),
					additionalAttributes: { custom: '1' }
				}
			)
			await send(peerChat, { text: 'next' })
			const retry = await requestAgain(peerChat, node.attrs.id!)
			expect(contentOf(retry).conversation).toBe('restored socket')
			expect(retry?.attrs.custom).toBeUndefined()
		})

		it('leaves the next ordinary message alone', async () => {
			await send(
				peerChat,
				{ text: 'patched' },
				{
					patchMessageBeforeSending: () => ({ conversation: 'changed' }),
					additionalAttributes: { edit: '3' },
					additionalNodes: [{ tag: 'extra', attrs: {} }]
				}
			)
			const { node } = await send(peerChat, { text: 'plain' }, { messageId: 'PLAIN' })
			expect(node.attrs).toEqual({ id: 'PLAIN', to: peerChat, type: 'text' })
			expect(contentOf(node).extendedTextMessage?.text).toBe('plain')
			expect(getBinaryNodeChild(node, 'extra')).toBeUndefined()
		})
	})

	it.each(['22222:3@s.whatsapp.net', '22222:3@hosted'])(
		'reports a message sent to the device %s after what goes on in its chat',
		async device => {
			await makeSock({ emitOwnEvents: true })
			let finish!: () => void
			const earlier = new Promise<void>(resolve => (finish = resolve))
			const lock = sock.messageMutex.mutex(peerChat, () => earlier)
			try {
				const { message } = await send(device, { text: 'hi' })
				await new Promise(resolve => setTimeout(resolve, 20))
				expect(upsertMessage).not.toHaveBeenCalled()

				finish()
				await lock
				await new Promise(resolve => setTimeout(resolve, 20))
				expect(upsertMessage.mock.calls).toEqual([[message, 'append']])
			} finally {
				finish()
			}
		}
	)

	describe('reporting token', () => {
		it.each([peerChat, group])('goes with a text to %s', async jid => {
			const { node } = await send(jid, { text: 'hello' })
			expect(getBinaryNodeChild(node, 'reporting')).toBeDefined()
		})

		it.each([peerChat, group])('does not go with a revoke in %s', async jid => {
			const { node } = await send(jid, { delete: { remoteJid: jid, fromMe: true, id: 'SENT' } })
			expect(node.attrs.edit).toBe('7')
			expect(getBinaryNodeChild(node, 'reporting')).toBeUndefined()
		})

		it('leaves the secret on the returned revoke', async () => {
			const { message } = await send(peerChat, { delete: { remoteJid: peerChat, fromMe: true, id: 'SENT' } })
			expect(message.message?.messageContextInfo?.messageSecret).toHaveLength(32)
		})

		it('goes with an edit', async () => {
			const { node } = await send(peerChat, { text: 'new', edit: { remoteJid: peerChat, fromMe: true, id: 'SENT' } })
			expect(getBinaryNodeChild(node, 'reporting')).toBeDefined()
		})

		it.each(['11111@s.whatsapp.net', '99999@lid'])('does not go to the chat with yourself (%s)', async jid => {
			const { node, message } = await send(jid, { text: 'note' })
			expect(getBinaryNodeChild(node, 'reporting')).toBeUndefined()
			// replies to the note still need its secret
			expect(message.message?.messageContextInfo?.messageSecret).toHaveLength(32)
		})

		it('goes to a LID that shares its digits with your phone number', async () => {
			const { node } = await send('11111@lid', { text: 'hello' })
			expect(getBinaryNodeChild(node, 'reporting')).toBeDefined()
		})
	})
	describe('nativeFlow.bizMode', () => {
		const order = { name: 'review_and_pay', params: { reference_id: 'A1' } }
		const pay = (jid: string, bizMode: NativeFlowOptions['bizMode'], buttons: NativeFlowButton[] = [order]) =>
			send(jid, { interactive: { body: 'Order', nativeFlow: { buttons, bizMode } } })
		const addLinkedDevice = () =>
			sock.userDevicesCache.set(peerChat, [
				{ user: '22222', server: 's.whatsapp.net', device: 0 },
				{ user: '22222', server: 's.whatsapp.net', device: 5 }
			])
		/** What each recipient of a stanza decrypts, phone first */
		const contentsOf = (node: BinaryNode) =>
			getBinaryNodeChildren(getBinaryNodeChild(node, 'participants'), 'to').map(to => contentOf(to))
		const buttonNames = (content: proto.IMessage) =>
			content.interactiveMessage?.nativeFlowMessage?.buttons?.map(b => b.name)
		const bizOf = (node: BinaryNode | undefined) => getBinaryNodeChildren(node, 'biz')

		const merchant = [{ tag: 'biz', attrs: { native_flow_name: 'order_details' } }]
		const nested = (name: string, attrs: Record<string, string> = {}) => [
			{
				tag: 'biz',
				attrs: {},
				content: [
					{
						tag: 'interactive',
						attrs: { type: 'native_flow', v: '1' },
						content: [{ tag: 'native_flow', attrs: { ...attrs, name } }]
					}
				]
			}
		]

		it.each([peerChat, group])('merchant names the flow in an attribute, also when sent again (%s)', async jid => {
			const { node } = await pay(jid, 'merchant')
			expect(bizOf(node)).toEqual(merchant)

			const again = await requestAgain(jid, node.attrs.id!, jid === group ? peerChat : undefined)
			expect(again?.attrs.id).toBe(node.attrs.id)
			expect(bizOf(again)).toEqual(merchant)
		})

		it.each<[NativeFlowOptions['bizMode'], unknown]>([
			['merchant', merchant],
			['interactive', nested('order_details')],
			[undefined, nested('order_details')],
			['compat', nested('mixed', { v: '9' })]
		])('goes with a message that mentions a group (%s)', async (bizMode, biz) => {
			const { node } = await send(group, {
				interactive: { body: 'Order @120363000000000000@g.us', nativeFlow: { buttons: [order], bizMode } },
				groupMentions: [{ groupJid: '120363000000000000@g.us', groupSubject: 'Team' }]
			} as AnyMessageContent)
			expect(contentOf(node).groupMentionedMessage?.message?.interactiveMessage).toBeTruthy()
			expect(bizOf(node)).toEqual(biz)
			expect(bizOf(await requestAgain(group, node.attrs.id!, peerChat))).toEqual(biz)
		})

		it.each([
			['order_details', order],
			['payment_info', { name: 'payment_info', params: {} }]
		])('interactive names %s in a nested node', async (name, button) => {
			const { node } = await pay(peerChat, 'interactive', [button])
			expect(bizOf(node)).toEqual(nested(name))
		})

		it('keeps the mixed name with compat', async () => {
			const { node } = await pay(peerChat, 'compat')
			expect(bizOf(node)).toEqual(nested('mixed', { v: '9' }))
		})

		// Android drops these flows without a notice when they are called mixed
		it.each<[string, NativeFlowButton]>([
			['order_details', order],
			['payment_info', { type: 'pix_key', name: 'Loja', key: 'pix@example.com', keyType: 'EMAIL' }],
			['payment_reminder', { type: 'payment_reminder', url: 'https://example.com/pay' }],
			['payment_info', { name: 'payment_info', params: { reference_id: 'A1' } }],
			['payment_status', { name: 'payment_status', params: { reference_id: 'A1' } }],
			['payment_method', { name: 'payment_method', params: { reference_id: 'A1' } }]
		])('names %s without a bizMode, also when sent again', async (name, button) => {
			const { node } = await pay(peerChat, undefined, [button])
			expect(bizOf(node)).toEqual(nested(name))
			expect(bizOf(await requestAgain(peerChat, node.attrs.id!))).toEqual(nested(name))
		})

		it.each<[string, NativeFlowButton]>([
			['a link', { type: 'cta_url', text: 'Open', url: 'https://example.com' }],
			[
				'a payment request',
				{ type: 'payment_request', text: 'Pay', method: { type: 'boleto', digitableLine: '03399' } }
			],
			['an order update', { type: 'order_status', referenceId: 'A1', status: 'shipped' }]
		])('keeps the mixed name of %s', async (_, button) => {
			const { node } = await pay(peerChat, undefined, [button])
			expect(bizOf(node)).toEqual(nested('mixed', { v: '9' }))
		})

		it('keeps an order button first for every device when a copy button follows', async () => {
			await addLinkedDevice()
			const { node } = await pay(peerChat, undefined, [order, { type: 'cta_copy', text: 'Copy', code: 'A1' }])
			expect(contentsOf(node).map(buttonNames)).toEqual([
				['review_and_pay', 'cta_copy'],
				['review_and_pay', 'cta_copy']
			])
		})

		it('still gives linked devices a link for an offer card next to an order', async () => {
			await addLinkedDevice()
			const { node } = await send(peerChat, {
				interactive: {
					body: 'Order',
					nativeFlow: { buttons: [order], limitedTimeOffer: { text: 'Sale', url: 'https://example.com' } }
				}
			})
			expect(bizOf(node)).toEqual(nested('order_details'))
			expect(contentsOf(node).map(buttonNames)).toEqual([['review_and_pay'], ['review_and_pay', 'cta_url']])
		})

		it('takes the name from the first button and keeps the order', async () => {
			const link: NativeFlowButton = { type: 'cta_url', text: 'Open', url: 'https://example.com' }
			const { node, message } = await pay(peerChat, 'merchant', [order, link])
			expect(bizOf(node)).toEqual(merchant)
			expect(message.message?.interactiveMessage?.nativeFlowMessage?.buttons?.map(b => b.name)).toEqual([
				'review_and_pay',
				'cta_url'
			])
			// WhatsApp Web shows no order button after another one
			await expect(pay(peerChat, 'merchant', [link, order])).rejects.toMatchObject({ output: { statusCode: 400 } })
		})

		it.each(['merchant', 'interactive'] as const)('refuses %s for a copy button that becomes a card', async bizMode => {
			const copy: NativeFlowButton = { type: 'cta_copy', text: 'Copy', code: 'A1' }
			const sendOffer = (mode: NativeFlowOptions['bizMode'], buttons: NativeFlowButton[]) =>
				send(peerChat, {
					interactive: { body: 'Code', nativeFlow: { buttons, bizMode: mode, copyButtonFormat: 'offer' } }
				})
			await expect(sendOffer(bizMode, [copy])).rejects.toMatchObject({ output: { statusCode: 400 } })
			expect(sendNode).not.toHaveBeenCalled()

			// the order button still names the flow, and the default mode still makes a card
			const named = await sendOffer(bizMode, [order, copy])
			expect(bizOf(named.node)).toEqual(bizMode === 'merchant' ? merchant : nested('order_details'))
			const { node, message } = await sendOffer('compat', [copy])
			expect(bizOf(node)).toEqual(nested('mixed', { v: '9' }))
			expect(message.message?.interactiveMessage?.nativeFlowMessage?.messageParamsJson).toContain('limited_time_offer')
		})

		it.each([
			['an unknown flow', [{ name: 'made_up' }]],
			['a name every object has', [{ name: 'constructor' }]],
			['no button', []]
		])('refuses %s instead of naming it', async (_, buttons) => {
			await expect(pay(peerChat, 'interactive', buttons)).rejects.toMatchObject({ output: { statusCode: 400 } })
			expect(sendNode).not.toHaveBeenCalled()
		})
	})
	describe('wrapped media', () => {
		const relay = async (message: proto.IMessage) => {
			await sock.relayMessage(peerChat, message, { messageId: 'MEDIA' })
			const node = sendNode.mock.calls.at(-1)![0]
			const to = getBinaryNodeChild(getBinaryNodeChild(node, 'participants'), 'to')
			return { node, enc: getBinaryNodeChild(to, 'enc') }
		}

		it('sends a document with a caption as a document', async () => {
			const { node, enc } = await relay({
				documentWithCaptionMessage: { message: { documentMessage: { caption: 'report' } } }
			})
			expect(node.attrs.type).toBe('media')
			expect(enc?.attrs.mediatype).toBe('document')
		})

		it('marks a voice note that plays once', async () => {
			const { node, enc } = await relay({
				viewOnceMessageV2Extension: { message: { audioMessage: { ptt: true, viewOnce: true } } }
			})
			expect(node.attrs.type).toBe('media')
			expect(enc?.attrs.mediatype).toBe('ptt')
			expect(getBinaryNodeChild(node, 'meta')?.attrs).toEqual({ view_once: 'true' })
		})
	})
	describe('wrappers on the wire', () => {
		const url = 'https://mmg.whatsapp.net/x'
		const documentMessage = { url, mimetype: 'application/pdf', caption: 'report' }
		const audioMessage = { url, mimetype: 'audio/ogg; codecs=opus', ptt: true }
		const forward = (message: proto.IMessage) => ({
			forward: { key: { remoteJid: peerChat, fromMe: true, id: 'OLD' }, message }
		})

		it.each([peerChat, group])('go around a document with a caption, also when sent again (%s)', async jid => {
			const { node, message } = await send(jid, forward({ documentMessage }))
			expect(message.message?.documentMessage?.caption).toBe('report')
			expect(message.message?.documentWithCaptionMessage).toBeFalsy()

			for (const sent of [node, await requestAgain(jid, node.attrs.id!, jid === group ? peerChat : undefined)]) {
				const content = contentOf(sent)
				expect(content.documentWithCaptionMessage?.message?.documentMessage?.caption).toBe('report')
				expect(content.documentMessage).toBeFalsy()
			}
		})

		it.each([peerChat, group])('mark a voice note that plays once, also when sent again (%s)', async jid => {
			const message = { viewOnceMessage: { message: { audioMessage: { ...audioMessage, viewOnce: true } } } }
			await sock.relayMessage(jid, message, { messageId: 'VOICE' })
			const node = sendNode.mock.calls.at(-1)![0]
			for (const sent of [node, await requestAgain(jid, 'VOICE', jid === group ? peerChat : undefined)]) {
				expect(contentOf(sent).viewOnceMessageV2Extension?.message?.audioMessage?.ptt).toBe(true)
				expect(contentOf(sent).viewOnceMessage).toBeFalsy()
			}
		})

		it('go around the new caption of a document', async () => {
			const key = { remoteJid: peerChat, fromMe: true, id: 'SENT' }
			const { node, message } = await send(peerChat, { editCaption: { key, mediaType: 'document', caption: 'new' } })
			expect(message.message?.protocolMessage?.editedMessage?.documentMessage?.caption).toBe('new')
			const { editedMessage } = contentOf(node).protocolMessage!
			expect(editedMessage?.documentWithCaptionMessage?.message?.documentMessage?.caption).toBe('new')
			expect(editedMessage?.documentMessage).toBeFalsy()
		})

		it('go around a quoted document with a caption', async () => {
			const quoted = { key: { remoteJid: peerChat, fromMe: false, id: 'DOC' }, message: { documentMessage } }
			const { node, message } = await send(peerChat, { text: 'reply' }, { quoted })
			const quote = (content?: proto.IMessage | null) => content?.extendedTextMessage?.contextInfo?.quotedMessage
			expect(quote(message.message)?.documentMessage?.caption).toBe('report')
			expect(quote(contentOf(node))?.documentWithCaptionMessage?.message?.documentMessage?.caption).toBe('report')
			expect(quote(contentOf(node))?.documentMessage).toBeFalsy()
		})
	})
	describe('quotes and group mentions', () => {
		const ownGroupMessage = {
			key: { remoteJid: group, fromMe: true, id: 'SENT' },
			message: { conversation: 'mine' }
		}
		const quotedParticipant = async () => {
			const { message } = await send(group, { text: 'reply' }, { quoted: ownGroupMessage })
			return message.message?.extendedTextMessage?.contextInfo?.participant
		}

		it('names you by LID when the cache says the group uses LIDs', async () => {
			const cachedGroupMetadata = jest.fn(async () => ({
				id: group,
				subject: 'G',
				owner: undefined,
				participants: [],
				addressingMode: WAMessageAddressingMode.LID
			}))
			await makeSock({ cachedGroupMetadata })
			expect(await quotedParticipant()).toBe('99999@lid')
			expect(ownGroupMessage.key).toEqual({ remoteJid: group, fromMe: true, id: 'SENT' })
		})

		it.each<[string, MiscMessageGenerationOptions, number]>([
			['once', {}, 1],
			['never, if the option says so', { useCachedGroupMetadata: false }, 0]
		])('reads the cache %s', async (_, options, reads) => {
			serverGroup.addressingMode = WAMessageAddressingMode.LID
			const cachedGroupMetadata = jest.fn(async () => serverGroup as GroupMetadata)
			await makeSock({ cachedGroupMetadata })
			const { node, message } = await send(group, { text: 'reply' }, { quoted: ownGroupMessage, ...options })
			expect(cachedGroupMetadata).toHaveBeenCalledTimes(reads)
			for (const content of [message.message, contentOf(node)]) {
				expect(content?.extendedTextMessage?.contextInfo?.participant).toBe('99999@lid')
			}
		})

		it('looks up the group of a message quoted in another chat', async () => {
			serverGroup.addressingMode = WAMessageAddressingMode.LID
			const cachedGroupMetadata = jest.fn(async () => serverGroup as GroupMetadata)
			await makeSock({ cachedGroupMetadata })
			const { message } = await send(peerChat, { text: 'reply' }, { quoted: ownGroupMessage })
			expect(message.message?.extendedTextMessage?.contextInfo?.participant).toBe('99999@lid')
			await send(peerChat, { text: 'reply' }, { quoted: ownGroupMessage, useCachedGroupMetadata: false })
			expect(cachedGroupMetadata).toHaveBeenCalledTimes(1)
		})

		it('names you by phone number when nothing is known about the group', async () => {
			expect(await quotedParticipant()).toBe('11111@s.whatsapp.net')
		})

		it('sends a text that mentions a group as a text', async () => {
			const { node } = await send(peerChat, {
				text: 'see @120363000000000000@g.us',
				groupMentions: [{ groupJid: '120363000000000000@g.us', groupSubject: 'Team' }]
			})
			expect(node.attrs.type).toBe('text')
		})
	})
	describe('caption edits', () => {
		const key = { remoteJid: peerChat, fromMe: true, id: 'SENT' }
		const editCaption = { key, mediaType: 'image' as const, caption: 'new' }

		it.each([peerChat, group])('go out as an edit without a file (%s)', async jid => {
			const { node, message } = await send(jid, { editCaption: { ...editCaption, key: { ...key, remoteJid: jid } } })
			expect(node.attrs.edit).toBe('1')
			expect(node.attrs.id).not.toBe('SENT')
			expect(message.message?.protocolMessage?.editedMessage?.imageMessage?.caption).toBe('new')

			const again = await requestAgain(jid, node.attrs.id!, jid === group ? peerChat : undefined)
			expect(again?.attrs).toMatchObject({ id: node.attrs.id, edit: '1' })
		})

		it.each<[string, Partial<WAMessageKey>]>([
			['of someone else', { fromMe: false }],
			['of another chat', { remoteJid: '44444@s.whatsapp.net' }]
		])('are refused for a message %s', async (_, wrong) => {
			const sending = send(peerChat, { editCaption: { ...editCaption, key: { ...key, ...wrong } } })
			await expect(sending).rejects.toMatchObject({ output: { statusCode: 400 } })
			expect(sendNode).not.toHaveBeenCalled()
		})

		it('are refused in channels', async () => {
			await expect(send('123@newsletter', { editCaption })).rejects.toMatchObject({ output: { statusCode: 400 } })
			expect(sendNode).not.toHaveBeenCalled()
		})
	})
	describe('comments', () => {
		const author = '77777@lid'
		const post: WAMessageKey = { remoteJid: group, fromMe: false, id: 'POST', participant: author }
		const messageSecret = new Uint8Array(32).fill(5)
		beforeEach(() => (serverGroup.isCommunityAnnounce = true))

		it('are encrypted with the secret of the post and name its thread', async () => {
			stored.set('POST', { messageSecret })
			const { node } = await send(group, { comment: { key: post, text: 'nice' } })

			expect(node.attrs.type).toBe('text')
			expect(node.attrs.edit).toBeUndefined()
			expect(getBinaryNodeChildren(node, 'meta').map(meta => meta.attrs)).toEqual([
				{ thread_msg_id: 'POST', thread_msg_sender_jid: author }
			])
			expect(getBinaryNodeChild(node, 'enc')?.attrs['decrypt-fail']).toBeUndefined()

			const content = contentOf(node)
			expect(content.encCommentMessage?.targetMessageKey).toMatchObject(post)
			expect(content.encCommentMessage?.encIv).toHaveLength(12)
			// the secret of the comment only travels inside the encrypted part (WAWebE2EProtoGenerator)
			expect(content.messageContextInfo?.messageSecret).toBeFalsy()
			expect(JSON.stringify(content)).not.toContain('nice')

			const result = await decryptMessageAddon(
				{
					key: { remoteJid: group, fromMe: false, id: node.attrs.id, participant: '99999@lid' },
					message: content
				},
				{ me: { id: '88888@s.whatsapp.net', lid: '88888@lid' }, getParent: async () => ({ messageSecret }) }
			)
			expect(result).toMatchObject({
				ok: true,
				kind: 'encComment',
				message: { conversation: 'nice' },
				usedJids: { original: author, addon: '99999@lid' }
			})
			expect(
				result.ok && result.kind === 'encComment' && result.message.messageContextInfo?.messageSecret
			).toHaveLength(32)
		})

		it('name the thread again when a device asks for them again', async () => {
			const { node } = await send(group, { comment: { key: post, text: 'nice', messageSecret } })
			const again = await requestAgain(group, node.attrs.id!, peerChat)
			expect(getBinaryNodeChild(again, 'meta')?.attrs).toEqual({ thread_msg_id: 'POST', thread_msg_sender_jid: author })
		})

		it('name you on your own post', async () => {
			const { node } = await send(group, {
				comment: { key: { remoteJid: group, fromMe: true, id: 'MINE' }, text: 'more', messageSecret }
			})
			expect(getBinaryNodeChild(node, 'meta')?.attrs).toEqual({
				thread_msg_id: 'MINE',
				thread_msg_sender_jid: '99999@lid'
			})
		})

		it('keep their own secret, and are reported by their own text', async () => {
			const { node } = await send(group, { comment: { key: post, text: 'nice', messageSecret } })
			const [key, content] = remember.mock.calls.at(-1)!
			expect(key).toEqual({ remoteJid: group, fromMe: true, id: node.attrs.id })
			const ownSecret = content.messageContextInfo!.messageSecret!
			expect(ownSecret).toHaveLength(32)
			expect(ownSecret).not.toEqual(messageSecret)

			// the same secret travels inside the encrypted part, and makes the token (WAWebReportingTokenUtils)
			const opened = await decryptMessageAddon(
				{
					key: { remoteJid: group, fromMe: false, id: node.attrs.id, participant: '99999@lid' },
					message: contentOf(node)
				},
				{ me: { id: '88888@s.whatsapp.net', lid: '88888@lid' }, getParent: async () => ({ messageSecret }) }
			)
			const inner = opened.ok && opened.kind === 'encComment' ? opened.message : undefined
			expect(inner?.messageContextInfo?.messageSecret).toEqual(ownSecret)
			const tokenKey = getReportingTokenKey(ownSecret, node.attrs.id!, '99999@lid', group)
			const token = createHmac('sha256', tokenKey)
				.update(getReportingTokenContent(proto.Message.encode({ conversation: 'nice' }).finish())!)
				.digest()
				.subarray(0, 16)
			const reporting = getBinaryNodeChild(node, 'reporting')
			expect(getBinaryNodeChild(reporting, 'reporting_token')?.content).toEqual(token)
		})

		it.each([
			['the cache says it is a normal group', false, true],
			['the server says so, as the cache does not know', undefined, false]
		])('are refused when %s', async (_, cached, server) => {
			serverGroup.isCommunityAnnounce = server
			await makeSock({
				cachedGroupMetadata: async () => ({ ...serverGroup, isCommunityAnnounce: cached }) as GroupMetadata
			})
			await expect(send(group, { comment: { key: post, text: 'nice', messageSecret } })).rejects.toMatchObject({
				output: { statusCode: 400 }
			})
			expect(sendNode).not.toHaveBeenCalled()
		})

		it('go out when only the server knows it is an announcement group', async () => {
			await makeSock({
				cachedGroupMetadata: async () => ({ ...serverGroup, isCommunityAnnounce: undefined }) as GroupMetadata
			})
			const { node } = await send(group, { comment: { key: post, text: 'nice', messageSecret } })
			expect(getBinaryNodeChild(node, 'meta')?.attrs.thread_msg_id).toBe('POST')
		})

		it.each<[string, string, Partial<CommentOptions>]>([
			['without the secret of the post', group, { messageSecret: undefined }],
			['without a text', group, { text: ' ' }],
			['on a post without an author', group, { key: { ...post, participant: undefined } }],
			['on a post of another group', group, { key: { ...post, remoteJid: '44444@g.us' } }],
			[
				'on a post whose other address is this group',
				group,
				{ key: { ...post, remoteJid: '44444@g.us', remoteJidAlt: group } }
			],
			['on a post by an author without a known LID', group, { key: { ...post, participant: peerChat } }],
			['outside of groups', peerChat, {}]
		])('are refused %s', async (_, jid, wrong) => {
			await expect(send(jid, { comment: { key: post, text: 'nice', messageSecret, ...wrong } })).rejects.toMatchObject({
				output: { statusCode: 400 }
			})
			expect(sendNode).not.toHaveBeenCalled()
		})
	})
})
