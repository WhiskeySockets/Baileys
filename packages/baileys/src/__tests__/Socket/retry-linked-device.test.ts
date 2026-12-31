import { jest } from '@jest/globals'
import P from 'pino'
import type { proto } from 'protococktail'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { BinaryNode } from '../../WABinary'

class FakeSocketClient extends AbstractSocketClient {
	sent: Uint8Array[] = []
	get isOpen() {
		return true
	}
	get isClosed() {
		return false
	}
	get isClosing() {
		return false
	}
	get isConnecting() {
		return false
	}
	connect() {}
	close() {}
	send(data: Uint8Array | string, cb?: (err?: Error) => void) {
		this.sent.push(typeof data === 'string' ? Buffer.from(data) : Uint8Array.from(data))
		cb?.()
		return true
	}
}

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { proto: WAProto } = await import('../../../WAProto/index.js')
const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { initAuthCreds } = await import('../../Utils/auth-utils')
const { decodeBinaryNode, getBinaryNodeChild, getBinaryNodeChildren, S_WHATSAPP_NET } = await import('../../WABinary')

const ME_PN = '5511999999999:4@s.whatsapp.net'
const ME_LID = '123456789012345:4@lid'
const ME_LID_COMPANION = '123456789012345:7@lid'
const PEER_LID = '222222222222222@lid'
const PEER_LID_DEV2 = '222222222222222:2@lid'
const PEER_LID_DEV3 = '222222222222222:3@lid'
const PEER_LID_HOSTED = '222222222222222:99@hosted.lid'
const PEER_PN = '5522222222222@s.whatsapp.net'
const PEER_PN_DEV2 = '5522222222222:2@s.whatsapp.net'
const PEER_PN_DEV3 = '5522222222222:3@s.whatsapp.net'
const PEER_PN_HOSTED = '5522222222222:99@hosted'
const GROUP = '120363000000000001@g.us'
const SENT_AT = '1700000000'

const decodeSentFrame = async (frame: Uint8Array): Promise<BinaryNode> => {
	for (const introSize of [0, 4]) {
		const length = (frame[introSize]! << 16) | (frame[introSize + 1]! << 8) | frame[introSize + 2]!
		if (length === frame.length - introSize - 3) {
			return decodeBinaryNode(Buffer.from(frame.subarray(introSize + 3)))
		}
	}

	throw new Error('unrecognised frame')
}

const decodePlaintext = (node: BinaryNode): proto.Message => {
	let enc = getBinaryNodeChild(node, 'enc')
	if (!enc) {
		const participants = getBinaryNodeChild(node, 'participants')
		const toNodes = participants ? getBinaryNodeChildren(participants, 'to') : []
		if (toNodes[0]) enc = getBinaryNodeChild(toNodes[0], 'enc')
	}

	const bytes = enc?.content as Uint8Array
	const pad = bytes[bytes.length - 1]!
	const unpadded = pad > 0 && pad <= 16 ? bytes.subarray(0, bytes.length - pad) : bytes
	return WAProto.Message.decode(unpadded)
}

const decodeText = (node: BinaryNode): string | null | undefined => {
	const msg = decodePlaintext(node)
	return msg.conversation ?? msg.extendedTextMessage?.text
}

const retryReceipt = (from: string, id: string, count = 1, recipient?: string, participant?: string): BinaryNode => ({
	tag: 'receipt',
	attrs: {
		from,
		id,
		type: 'retry',
		t: SENT_AT,
		...(recipient ? { recipient } : {}),
		...(participant ? { participant } : {})
	},
	content: [{ tag: 'retry', attrs: { count: String(count), id, t: SENT_AT, v: '1' } }]
})

const setup = async ({
	maxMsgRetryCount = 5,
	enableRecentMessageCache = true,
	getMessage,
	patchMessageBeforeSending
}: {
	maxMsgRetryCount?: number
	enableRecentMessageCache?: boolean
	getMessage?: (key: proto.IMessageKey) => Promise<proto.IMessage | undefined>
	patchMessageBeforeSending?: (
		message: proto.IMessage,
		recipientJids?: string[]
	) => proto.IMessage | Promise<proto.IMessage>
} = {}) => {
	const creds = initAuthCreds()
	creds.me = { id: ME_PN, lid: ME_LID, name: 'Me' }

	const devices = new Map<string, { user: string; server: string; device: number }[]>([
		[
			PEER_LID,
			[
				{ user: '222222222222222', server: 'lid', device: 0 },
				{ user: '222222222222222', server: 'lid', device: 2 },
				{ user: '222222222222222', server: 'lid', device: 3 },
				{ user: '222222222222222', server: 'hosted.lid', device: 99 }
			]
		],
		[
			PEER_PN,
			[
				{ user: '5522222222222', server: 's.whatsapp.net', device: 0 },
				{ user: '5522222222222', server: 's.whatsapp.net', device: 2 },
				{ user: '5522222222222', server: 's.whatsapp.net', device: 3 },
				{ user: '5522222222222', server: 'hosted', device: 99 }
			]
		],
		['123456789012345@lid', [{ user: '123456789012345', server: 'lid', device: 4 }]],
		['5511999999999@s.whatsapp.net', [{ user: '5511999999999', server: 's.whatsapp.net', device: 4 }]]
	])

	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		logger: P({ level: 'silent' }),
		markOnlineOnConnect: false,
		maxMsgRetryCount,
		enableRecentMessageCache,
		getMessage: getMessage ?? (async () => undefined),
		cachedGroupMetadata: async id => ({
			id,
			subject: 'Group',
			owner: undefined,
			addressingMode: 'lid' as never,
			participants: [{ id: ME_LID.replace(':4', '') }, { id: PEER_LID }]
		}),
		...(patchMessageBeforeSending ? { patchMessageBeforeSending } : {}),
		userDevicesCache: {
			get: k => devices.get(k) as never,
			set: (k, v) => void devices.set(k, v as never),
			del: k => void devices.delete(k),
			flushAll: () => devices.clear()
		},
		auth: { creds, keys: { get: async () => ({}), set: async () => {} } },
		makeSignalRepository: (auth, logger, pnFromLIDUSync) => ({
			...DEFAULT_CONNECTION_CONFIG.makeSignalRepository(auth, logger, pnFromLIDUSync),
			validateSession: async () => ({ exists: true }),
			getSessionInfo: async () => null,
			encryptMessage: async ({ data }) => ({ type: 'msg' as const, ciphertext: new Uint8Array(data) })
		})
	})

	const ws = sock.ws as unknown as FakeSocketClient
	const answered = new Set<string>()
	const sentNodes: BinaryNode[] = []
	const pump = async () => {
		while (sentNodes.length < ws.sent.length) {
			sentNodes.push(await decodeSentFrame(ws.sent[sentNodes.length]!))
		}

		for (const node of sentNodes) {
			const id = node.attrs.id
			if (node.tag !== 'iq' || !id || answered.has(id)) continue
			answered.add(id)
			sock.ws.emit(`TAG:${id}`, {
				tag: 'iq',
				attrs: { id, type: 'result', from: S_WHATSAPP_NET },
				content: [{ tag: 'list', attrs: {} }]
			})
		}
	}

	let stopped = false
	const responder = (async () => {
		while (!stopped) {
			await pump()
			await new Promise(resolve => setTimeout(resolve, 2))
		}
	})()

	const [handleReceipt] = sock.ws.listeners('CB:receipt') as ((node: BinaryNode) => Promise<void>)[]

	return {
		sock,
		receive: (node: BinaryNode) => handleReceipt!(node),
		sentMessages: async () => {
			await pump()
			return sentNodes.filter(n => n.tag === 'message')
		},
		resendsFor: async (id: string) => {
			await pump()
			return sentNodes.filter(n => n.tag === 'message' && n.attrs.id === id && n.attrs.device_fanout === 'false')
		},
		end: async () => {
			stopped = true
			await responder
			await new Promise(resolve => setTimeout(resolve, 30))
			await sock.end(undefined)
		}
	}
}

describe('retry receipts from a linked device in direct chats', () => {
	it.each([
		['LID linked device', PEER_LID, PEER_LID_DEV2],
		['PN linked device', PEER_PN, PEER_PN_DEV2],
		['LID hosted device', PEER_LID, PEER_LID_HOSTED],
		['PN hosted device', PEER_PN, PEER_PN_HOSTED]
	])('finds a cached message when asked by a %s and resends only to that device', async (_, chatJid, deviceJid) => {
		const client = await setup()
		try {
			const sent = await client.sock.sendMessage(chatJid, { text: 'cached-hello' })
			const id = sent!.key.id!

			await client.receive(retryReceipt(deviceJid, id, 1))

			const resends = await client.resendsFor(id)
			expect(resends).toHaveLength(1)
			expect(resends[0]!.attrs.to).toBe(deviceJid)
			expect(decodeText(resends[0]!)).toBe('cached-hello')
		} finally {
			await client.end()
		}
	})

	it.each([
		['LID linked device', PEER_LID, PEER_LID_DEV2],
		['PN linked device', PEER_PN, PEER_PN_DEV2],
		['LID hosted device', PEER_LID, PEER_LID_HOSTED],
		['PN hosted device', PEER_PN, PEER_PN_HOSTED]
	])('passes the normalized chat JID to getMessage for a %s when the cache is off', async (_, chatJid, deviceJid) => {
		const seenKeys: proto.IMessageKey[] = []
		const byChatAndId = new Map<string, proto.IMessage>([[`${chatJid}:MSG_STORE`, { conversation: 'from-store' }]])
		const client = await setup({
			enableRecentMessageCache: false,
			getMessage: async key => {
				seenKeys.push({ ...key })
				return byChatAndId.get(`${key.remoteJid}:${key.id}`)
			}
		})
		try {
			await client.receive(retryReceipt(deviceJid, 'MSG_STORE', 1))

			expect(seenKeys).toEqual([{ remoteJid: chatJid, id: 'MSG_STORE', fromMe: true, participant: deviceJid }])
			const resends = await client.resendsFor('MSG_STORE')
			expect(resends).toHaveLength(1)
			expect(resends[0]!.attrs.to).toBe(deviceJid)
			expect(decodePlaintext(resends[0]!).conversation).toBe('from-store')
		} finally {
			await client.end()
		}
	})

	it.each([
		['LID linked device', PEER_LID, PEER_LID_DEV2],
		['PN linked device', PEER_PN, PEER_PN_DEV2]
	])('keeps raw content and per-message overrides (#3579) on retry from a %s', async (_, chatJid, deviceJid) => {
		const client = await setup({
			patchMessageBeforeSending: msg => {
				if (msg.extendedTextMessage) {
					msg.extendedTextMessage.contextInfo = { forwardingScore: 3 }
				}

				return msg
			}
		})
		try {
			const sent = await client.sock.sendMessage(
				chatJid,
				{ raw: { extendedTextMessage: { text: 'raw-hello', title: 'raw-title' } } },
				{
					additionalAttributes: { custom_attr: 'kept' },
					additionalNodes: [
						{ tag: 'meta', attrs: { m: '1' } },
						{ tag: 'biz', attrs: { b: '1' } },
						{ tag: 'xtra', attrs: { x: '42' } }
					],
					patchMessageBeforeSending: (msg, jids) =>
						(jids ?? []).map(recipientJid => ({
							...msg,
							extendedTextMessage: {
								...msg.extendedTextMessage,
								text: `for:${recipientJid}:${msg.extendedTextMessage?.text}`
							},
							recipientJid
						}))
				}
			)
			const id = sent!.key.id!

			await client.receive(retryReceipt(deviceJid, id, 1))

			const resends = await client.resendsFor(id)
			expect(resends).toHaveLength(1)
			const resend = resends[0]!
			expect(resend.attrs.to).toBe(deviceJid)
			expect(resend.attrs.custom_attr).toBe('kept')
			expect(getBinaryNodeChild(resend, 'meta')?.attrs.m).toBe('1')
			expect(getBinaryNodeChild(resend, 'biz')?.attrs.b).toBe('1')
			expect(getBinaryNodeChild(resend, 'xtra')?.attrs.x).toBe('42')
			const decoded = decodePlaintext(resend)
			expect(decoded.extendedTextMessage?.text).toBe(`for:${deviceJid}:raw-hello`)
			expect(decoded.extendedTextMessage?.title).toBe('raw-title')
			expect(decoded.extendedTextMessage?.contextInfo?.forwardingScore).toBe(3)
		} finally {
			await client.end()
		}
	})

	it('serves two devices asking at once from the cache and keeps retry budgets per device', async () => {
		const client = await setup({ maxMsgRetryCount: 2 })
		try {
			const sent = await client.sock.sendMessage(PEER_LID, { text: 'multi-device-msg' })
			const id = sent!.key.id!

			// Primary phone and two linked devices ask at the same time
			await Promise.all([
				client.receive(retryReceipt(PEER_LID, id, 1)),
				client.receive(retryReceipt(PEER_LID_DEV2, id, 1)),
				client.receive(retryReceipt(PEER_LID_DEV3, id, 1))
			])

			const firstBatch = await client.resendsFor(id)
			expect(firstBatch.map(n => n.attrs.to).sort()).toEqual([PEER_LID, PEER_LID_DEV2, PEER_LID_DEV3].sort())
			for (const resend of firstBatch) {
				expect(decodeText(resend)).toBe('multi-device-msg')
			}

			// Exhaust device 2's retry budget (maxMsgRetryCount = 2): one more succeeds, third is refused
			await client.receive(retryReceipt(PEER_LID_DEV2, id, 2))
			await client.receive(retryReceipt(PEER_LID_DEV2, id, 3))

			// Device 3 still has its second retry available
			await client.receive(retryReceipt(PEER_LID_DEV3, id, 2))
			await client.receive(retryReceipt(PEER_LID_DEV3, id, 3))

			const allResends = await client.resendsFor(id)
			const countsByTarget = allResends.reduce<Record<string, number>>((acc, n) => {
				const to = n.attrs.to!
				acc[to] = (acc[to] ?? 0) + 1
				return acc
			}, {})
			expect(countsByTarget).toEqual({
				[PEER_LID]: 1,
				[PEER_LID_DEV2]: 2,
				[PEER_LID_DEV3]: 2
			})
		} finally {
			await client.end()
		}
	})

	it('serves two linked devices asking at once for a raw message with per-message options', async () => {
		const client = await setup()
		try {
			const sent = await client.sock.sendMessage(
				PEER_PN,
				{ raw: { extendedTextMessage: { text: 'shared-raw' } } },
				{
					additionalAttributes: { custom_tag: 'yes' },
					patchMessageBeforeSending: (msg, jids) =>
						(jids ?? []).map(recipientJid => ({
							...msg,
							extendedTextMessage: {
								...msg.extendedTextMessage,
								text: `${recipientJid}:${msg.extendedTextMessage?.text}`
							},
							recipientJid
						}))
				}
			)
			const id = sent!.key.id!

			await Promise.all([
				client.receive(retryReceipt(PEER_PN_DEV2, id, 1)),
				client.receive(retryReceipt(PEER_PN_DEV3, id, 1))
			])

			const resends = await client.resendsFor(id)
			expect(resends).toHaveLength(2)
			const byTarget = new Map(resends.map(n => [n.attrs.to, n]))
			for (const target of [PEER_PN_DEV2, PEER_PN_DEV3]) {
				const node = byTarget.get(target)
				expect(node?.attrs.custom_tag).toBe('yes')
				expect(decodePlaintext(node!).extendedTextMessage?.text).toBe(`${target}:shared-raw`)
			}
		} finally {
			await client.end()
		}
	})

	it.each([
		['a direct chat', PEER_LID],
		['a group', GROUP]
	])('gives every device in %s the same content when a hook changes messages in place', async (_, chatJid) => {
		const client = await setup({
			patchMessageBeforeSending: msg => {
				const content = msg.interactiveMessage
				if (content) content.body!.text += '!'
				return msg
			}
		})
		const isGroup = chatJid === GROUP
		const ask = (device: string, id: string, count: number) =>
			client.receive(isGroup ? retryReceipt(chatJid, id, count, undefined, device) : retryReceipt(device, id, count))
		try {
			const sent = await client.sock.sendMessage(chatJid, {
				interactive: { body: 'hello', nativeFlow: { buttons: [{ type: 'cta_copy', text: 'Copy', code: '1' }] } }
			})
			const id = sent!.key.id!

			await ask(PEER_LID_DEV2, id, 1)
			await ask(PEER_LID_DEV3, id, 1)
			await ask(PEER_LID_DEV2, id, 2)

			const resends = (await client.sentMessages()).filter(node => node.attrs.id === id).slice(1)
			expect(resends).toHaveLength(3)
			const texts = resends.map(node => {
				const message = decodePlaintext(node)
				return (message.viewOnceMessage?.message ?? message).interactiveMessage?.body?.text
			})
			expect(texts[0]).toMatch(/^hello!+$/)
			expect(texts).toEqual([texts[0], texts[0], texts[0]])
			const biz = resends.map(node => getBinaryNodeChild(node, 'biz'))
			expect(biz[0]).toBeDefined()
			expect(biz).toEqual([biz[0], biz[0], biz[0]])
		} finally {
			await client.end()
		}
	})

	it('leaves primary device, own linked device, and ordinary receipts unchanged', async () => {
		const client = await setup()
		const updates: unknown[] = []
		const receipts: unknown[] = []
		client.sock.ev.on('messages.update', u => updates.push(...u))
		client.sock.ev.on('message-receipt.update', r => receipts.push(...r))
		try {
			const sent = await client.sock.sendMessage(PEER_LID, { text: 'plain-main' })
			const id = sent!.key.id!

			// Primary device retry
			await client.receive(retryReceipt(PEER_LID, id, 1))
			// Own companion device retry (with recipient=PEER_LID)
			await client.receive(retryReceipt(ME_LID_COMPANION, id, 1, PEER_LID))

			const resends = await client.resendsFor(id)
			expect(resends).toHaveLength(2)
			expect(resends[0]!.attrs.to).toBe(PEER_LID)
			expect(resends[0]!.attrs.recipient).toBeUndefined()
			expect(resends[1]!.attrs.to).toBe(ME_LID_COMPANION)
			expect(resends[1]!.attrs.recipient).toBe(PEER_LID)

			// Ordinary read receipt keeps exact existing event shape and key
			await client.receive({
				tag: 'receipt',
				attrs: { from: PEER_LID_DEV2, id, type: 'read', t: SENT_AT }
			})
			expect(updates).toEqual([
				{
					key: { remoteJid: PEER_LID_DEV2, id, fromMe: true, participant: undefined },
					update: { status: WAProto.WebMessageInfo.Status.READ }
				}
			])
			expect(receipts).toEqual([
				{
					key: { remoteJid: PEER_LID_DEV2, id, fromMe: true, participant: undefined },
					receipt: { userJid: PEER_LID, readTimestamp: Number(SENT_AT) }
				}
			])
		} finally {
			await client.end()
		}
	})
})
