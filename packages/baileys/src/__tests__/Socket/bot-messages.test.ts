import NodeCache from '@cacheable/node-cache'
import { jest } from '@jest/globals'
import P from 'pino'
import { proto } from 'protococktail'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { GroupMetadata, SocketConfig, WAMessageUpdate } from '../../Types'
import type { BinaryNode } from '../../WABinary'

const sentFrames: Uint8Array[] = []

// Stands in for the WebSocket so the socket runs offline; it records each frame sent.
class RecordingSocketClient extends AbstractSocketClient {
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
		sentFrames.push(typeof data === 'string' ? Buffer.from(data) : Uint8Array.from(data))
		cb?.()
		return true
	}
}

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: RecordingSocketClient
}))

const { default: makeWASocket } = await import('../../Socket')
const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { initAuthCreds } = await import('../../Utils/auth-utils')
const { deriveBotMessageSecret } = await import('../../Utils/bot-message')
const { encodeWAMessage, unpadRandomMax16 } = await import('../../Utils/generics')
const { messageSecretCrypto } = await import('../../Utils/message-secret-crypto')
const { decodeBinaryNode, getAllBinaryNodeChildren, getBinaryNodeChild, META_AI_BOT_JID } =
	await import('../../WABinary')

const ME_PN_USER = '15550001111'
const ME_ID = `${ME_PN_USER}:4@s.whatsapp.net`
const ME_LID_USER = '15550009999'
// Our LID matches the synthetic reply vector's target sender (15550009999@lid).
const ME_LID = `${ME_LID_USER}:4@lid`
const ME_LID_BARE = `${ME_LID_USER}@lid`
const PEER_LID_USER = '222222222222222'
const PEER_LID = `${PEER_LID_USER}@lid`
const GROUP_JID = '120363000000000000@g.us'
const BOT = META_AI_BOT_JID
const SECRET = Uint8Array.from({ length: 32 }, (_, i) => i)
const IV = Buffer.from('000102030405060708090a0b', 'hex')

// Before the Noise handshake a frame is the intro header (first frame only), a 3-byte length, then the node.
const decodeSentNode = async (frame: Uint8Array): Promise<BinaryNode> => {
	for (let offset = 0; offset + 3 <= frame.length; offset++) {
		const length = (frame[offset]! << 16) | (frame[offset + 1]! << 8) | frame[offset + 2]!
		if (length === frame.length - offset - 3) {
			return decodeBinaryNode(Buffer.from(frame.subarray(offset + 3)))
		}
	}

	throw new Error('frame without a length prefix')
}

const sentNodes = () => Promise.all(sentFrames.map(decodeSentNode))

const makeMsmsgEnvelope = (
	plaintextMsg: proto.IMessage,
	secret: Uint8Array,
	msgId: string,
	targetSender: string,
	botJid = BOT
) => {
	const encPayload = messageSecretCrypto.encryptBotMessage(proto.Message.encode(plaintextMsg).finish(), secret, IV, {
		msgId,
		targetSender,
		botJid
	})
	return proto.MessageSecretMessage.encode({ version: 0, encIv: IV, encPayload }).finish()
}

type SocketFixture = {
	sock: ReturnType<typeof makeWASocket>
	encrypted: { jid: string; data: Uint8Array }[]
	groupEncrypted: { group: string; data: Uint8Array }[]
}

const withSocket = async (
	{
		getMessage = async () => undefined,
		hasSession = () => true,
		encryptType = () => 'msg',
		decrypted = { conversation: 'unused' },
		groupParticipants = [
			{ id: ME_LID_BARE, admin: null },
			{ id: PEER_LID, admin: null }
		],
		config = {}
	}: {
		getMessage?: (key: proto.IMessageKey) => Promise<proto.IMessage | undefined>
		hasSession?: (jid: string) => boolean
		encryptType?: (jid: string) => 'msg' | 'pkmsg'
		/** what a Signal-encrypted stanza decrypts to */
		decrypted?: proto.IMessage
		groupParticipants?: { id: string; admin: null }[]
		config?: Partial<Pick<SocketConfig, 'patchMessageBeforeSending' | 'shouldIgnoreJid'>>
	},
	run: (fixture: SocketFixture) => Promise<void>
) => {
	const creds = initAuthCreds()
	creds.me = { id: ME_ID, lid: ME_LID, name: 'Test' }
	const userDevicesCache = new NodeCache<unknown>({ stdTTL: 300, useClones: false })
	await userDevicesCache.set(`${ME_LID_USER}@lid`, [
		{ user: ME_LID_USER, server: 'lid', device: 0 },
		{ user: ME_LID_USER, server: 'lid', device: 4 }
	])
	await userDevicesCache.set(`${ME_PN_USER}@s.whatsapp.net`, [
		{ user: ME_PN_USER, server: 's.whatsapp.net', device: 0 },
		{ user: ME_PN_USER, server: 's.whatsapp.net', device: 4 }
	])
	await userDevicesCache.set(PEER_LID, [{ user: PEER_LID_USER, server: 'lid', device: 0 }])
	const encrypted: { jid: string; data: Uint8Array }[] = []
	const groupEncrypted: { group: string; data: Uint8Array }[] = []
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		...config,
		logger: P({ level: 'silent' }),
		auth: { creds, keys: { get: async () => ({}), set: async () => {} } },
		userDevicesCache: userDevicesCache as never,
		// nothing answers queries offline; let them time out quickly
		defaultQueryTimeoutMs: 300,
		getMessage,
		cachedGroupMetadata: async () =>
			({
				id: GROUP_JID,
				subject: 'Test Group',
				addressingMode: 'lid',
				participants: groupParticipants
			}) as GroupMetadata,
		makeSignalRepository: (auth, logger, pnFromLIDUSync) => ({
			...DEFAULT_CONNECTION_CONFIG.makeSignalRepository(auth, logger, pnFromLIDUSync),
			validateSession: async (jid: string) => ({ exists: hasSession(jid) }),
			decryptMessage: async () => encodeWAMessage(decrypted),
			encryptMessage: async ({ jid, data }) => {
				encrypted.push({ jid, data })
				return { type: encryptType(jid), ciphertext: new Uint8Array([1, 2, 3]) }
			},
			encryptGroupMessage: async ({ group, data }) => {
				groupEncrypted.push({ group, data })
				return {
					ciphertext: new Uint8Array([4, 5, 6]),
					senderKeyDistributionMessage: new Uint8Array([7, 8, 9])
				}
			}
		})
	})

	try {
		sentFrames.length = 0
		await run({ sock, encrypted, groupEncrypted })
	} finally {
		await sock.end(undefined)
	}
}

type Received = {
	upserts: proto.IWebMessageInfo[]
	updates: WAMessageUpdate[]
	nodes: BinaryNode[]
}

// Feed the stanza in and wait until the handler's last step (the upsert, update, or ack) is visible.
const receive = async (sock: ReturnType<typeof makeWASocket>, stanza: BinaryNode, done: (r: Received) => boolean) => {
	// Drain any buffered events from earlier calls (such as sendMessage's append upsert)
	sock.ev.flush()
	const upserts: proto.IWebMessageInfo[] = []
	const updates: WAMessageUpdate[] = []
	const onUpsert = ({ messages, type }: { messages: proto.IWebMessageInfo[]; type: string }) => {
		if (type === 'notify') {
			upserts.push(...messages)
		}
	}

	const onUpdate = (u: WAMessageUpdate[]) => updates.push(...u)
	sock.ev.on('messages.upsert', onUpsert)
	sock.ev.on('messages.update', onUpdate)
	try {
		sentFrames.length = 0
		sock.ws.emit('CB:message', stanza)
		const deadline = Date.now() + 3000
		let received: Received = { upserts, updates, nodes: [] }
		while (Date.now() < deadline) {
			sock.ev.flush()
			received = { upserts, updates, nodes: await sentNodes() }
			if (done(received)) break
			await new Promise(resolve => setTimeout(resolve, 10))
		}

		return received
	} finally {
		sock.ev.off('messages.upsert', onUpsert)
		sock.ev.off('messages.update', onUpdate)
	}
}

const upserted = ({ upserts }: Received) => upserts.length > 0
const updated = ({ updates }: Received) => updates.length > 0
const acked = ({ nodes }: Received) => nodes.some(node => node.tag === 'ack')
const decodePadded = (data: Uint8Array) =>
	proto.Message.toObject(proto.Message.decode(unpadRandomMax16(data))) as proto.IMessage

describe('sending to a native bot', () => {
	it('uses the supplied bot node once in place of the direct chat marker', async () => {
		await withSocket({}, async ({ sock }) => {
			const bot = { tag: 'bot', attrs: { custom: '1' } }
			await sock.sendMessage(BOT, { text: 'hi' }, { additionalNodes: [bot] })
			const stanza = (await sentNodes()).find(node => node.tag === 'message')
			expect(getAllBinaryNodeChildren(stanza!).filter(node => node.tag === 'bot')).toEqual([bot])
		})
	})

	it('sends the bot a message carrying a messageSecret, persona and direct <bot> node, and keeps them on the message', async () => {
		await withSocket({}, async ({ sock, encrypted }) => {
			const message: proto.IMessage = { conversation: 'hi' }
			await sock.relayMessage(BOT, message, { messageId: 'PROMPT_1' })

			const secret = message.messageContextInfo?.messageSecret
			expect(secret?.length).toBe(32)
			expect(message.messageContextInfo?.botMetadata?.personaId).toBe('867051314767696$760019659443059')

			const toBot = encrypted.find(item => item.jid === BOT)
			expect(toBot).toBeDefined()
			expect(decodePadded(toBot!.data).conversation).toBe('hi')
			expect(Buffer.from(decodePadded(toBot!.data).messageContextInfo!.messageSecret!)).toEqual(Buffer.from(secret!))

			const toOwnPhone = encrypted.find(item => item.jid === ME_LID_BARE)
			expect(toOwnPhone).toBeDefined()
			expect(decodePadded(toOwnPhone!.data).deviceSentMessage?.destinationJid).toBe(BOT)

			const stanza = (await sentNodes()).find(node => node.tag === 'message')
			expect(stanza?.attrs.to).toBe(BOT)
			const recipients = getAllBinaryNodeChildren(getBinaryNodeChild(stanza, 'participants')!).map(
				node => node.attrs.jid
			)
			expect(recipients).toEqual(expect.arrayContaining([BOT, ME_LID_BARE]))
			expect(getBinaryNodeChild(stanza, 'bot')?.attrs).toEqual({
				persona_type: 'default',
				agent_engagement_type: 'direct_chat'
			})
			expect(getBinaryNodeChild(stanza, 'tctoken')).toBeUndefined()
		})
	})

	it("asks the server for the bot's Signal session by its bot JID", async () => {
		await withSocket({ hasSession: jid => jid !== BOT }, async ({ sock }) => {
			// the session query goes unanswered offline and times out; only its contents matter here
			await sock.relayMessage(BOT, { conversation: 'hi' }, { messageId: 'PROMPT_3' })

			const keyQuery = (await sentNodes()).find(node => node.tag === 'iq' && node.attrs.xmlns === 'encrypt')
			const users = getAllBinaryNodeChildren(getBinaryNodeChild(keyQuery, 'key')!).map(node => node.attrs.jid)
			expect(users).toEqual([BOT])
		})
	})

	it('keeps an existing messageSecret and persona', async () => {
		await withSocket({}, async ({ sock }) => {
			const message: proto.IMessage = {
				conversation: 'hi',
				messageContextInfo: { messageSecret: SECRET, botMetadata: { personaId: 'custom' } }
			}
			await sock.relayMessage(BOT, message, { messageId: 'PROMPT_2' })

			expect(message.messageContextInfo?.messageSecret).toBe(SECRET)
			expect(message.messageContextInfo?.botMetadata?.personaId).toBe('custom')
		})
	})
})

describe('receiving a native bot reply', () => {
	// Message { conversation: "test-ai" } encrypted for reply RESPONSE_FIXTURE_1 under SECRET (synthetic, not user data)
	const reply: BinaryNode = {
		tag: 'message',
		attrs: { id: 'RESPONSE_FIXTURE_1', from: BOT, t: '1700000000', type: 'text' },
		content: [
			{ tag: 'meta', attrs: { target_id: 'PROMPT_1' } },
			{
				tag: 'enc',
				attrs: { v: '2', type: 'msmsg' },
				content: proto.MessageSecretMessage.encode({
					version: 0,
					encIv: IV,
					encPayload: Buffer.from('60b618fee5dc5d068259e089a357c3db42eb3841c3d969d4dd', 'hex')
				}).finish()
			}
		]
	}

	it('decrypts the reply with the secret of our prompt and acknowledges it', async () => {
		const lookups: proto.IMessageKey[] = []
		await withSocket(
			{
				getMessage: async key => {
					lookups.push(key)
					return { conversation: 'prompt', messageContextInfo: { messageSecret: SECRET } }
				}
			},
			async ({ sock }) => {
				const { upserts, nodes } = await receive(sock, reply, upserted)

				expect(lookups).toEqual([{ remoteJid: BOT, id: 'PROMPT_1', fromMe: true }])
				expect(upserts.map(msg => msg.message?.conversation)).toEqual(['test-ai'])
				const receipt = nodes.find(node => node.tag === 'receipt')
				expect(receipt?.attrs).toMatchObject({ id: 'RESPONSE_FIXTURE_1', to: BOT })
				expect(nodes.some(node => node.tag === 'ack' && node.attrs.error)).toBe(false)
			}
		)
	})

	it('decrypts streamed first and last edits and matches the edit to the first reply id', async () => {
		await withSocket({}, async ({ sock }) => {
			const prompt: proto.IMessage = { conversation: 'tell me a joke' }
			await sock.relayMessage(BOT, prompt, { messageId: 'PROMPT_STREAM' })
			const promptSecret = prompt.messageContextInfo!.messageSecret!

			const firstStanza: BinaryNode = {
				tag: 'message',
				attrs: { id: 'REPLY_STREAM_1', from: BOT, t: '1700000001', type: 'text' },
				content: [
					{ tag: 'meta', attrs: { target_id: 'PROMPT_STREAM' } },
					{ tag: 'bot', attrs: { edit: 'first' } },
					{
						tag: 'enc',
						attrs: { v: '2', type: 'msmsg' },
						content: makeMsmsgEnvelope({ conversation: 'Why did...' }, promptSecret, 'REPLY_STREAM_1', ME_LID_BARE)
					}
				]
			}
			const first = await receive(sock, firstStanza, upserted)
			expect(first.upserts[0]?.message?.conversation).toBe('Why did...')

			// Streamed last edit encrypted with the edited reply's id (REPLY_STREAM_1)
			const lastStanza: BinaryNode = {
				tag: 'message',
				attrs: { id: 'REPLY_STREAM_2', from: BOT, t: '1700000002', type: 'text' },
				content: [
					{ tag: 'meta', attrs: { target_id: 'PROMPT_STREAM' } },
					{ tag: 'bot', attrs: { edit: 'last', edit_target_id: 'REPLY_STREAM_1' } },
					{
						tag: 'enc',
						attrs: { v: '2', type: 'msmsg' },
						content: makeMsmsgEnvelope(
							{
								protocolMessage: {
									type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
									key: { id: 'REPLY_STREAM_1', remoteJid: BOT, fromMe: false },
									editedMessage: { conversation: 'Why did the chicken cross the road?' },
									timestampMs: 1700000002000
								}
							},
							promptSecret,
							'REPLY_STREAM_1',
							ME_LID_BARE
						)
					}
				]
			}
			const last = await receive(sock, lastStanza, updated)
			expect(last.updates).toHaveLength(1)
			expect(last.updates[0]?.key).toMatchObject({ remoteJid: BOT, id: 'REPLY_STREAM_1', fromMe: false })
			expect(last.updates[0]?.update.message?.editedMessage?.message?.conversation).toBe(
				'Why did the chicken cross the road?'
			)
		})
	})

	it('nacks with 495 and sends no retry receipt when the secret is missing', async () => {
		await withSocket({}, async ({ sock }) => {
			const { upserts, nodes } = await receive(sock, reply, acked)

			expect(upserts).toEqual([])
			expect(nodes.find(node => node.tag === 'ack')?.attrs).toMatchObject({ id: 'RESPONSE_FIXTURE_1', error: '495' })
			expect(nodes.some(node => node.tag === 'receipt')).toBe(false)
		})
	})

	it('nacks msmsg from a non-bot sender without calling getMessage', async () => {
		const getMessage = jest.fn(async () => ({ conversation: 'prompt', messageContextInfo: { messageSecret: SECRET } }))
		await withSocket({ getMessage }, async ({ sock }) => {
			const spoofed: BinaryNode = {
				...reply,
				attrs: { ...reply.attrs, id: 'SPOOFED_1', from: PEER_LID }
			}
			const { upserts, nodes } = await receive(sock, spoofed, acked)

			expect(upserts).toEqual([])
			expect(getMessage).not.toHaveBeenCalled()
			expect(nodes.find(node => node.tag === 'ack')?.attrs).toMatchObject({ id: 'SPOOFED_1', error: '495' })
		})
	})

	it("files our other device's copy of a message to the bot under the bot chat and receipts it to that device", async () => {
		const OWN_PHONE = '15550009999:2@lid'
		const copy: BinaryNode = {
			tag: 'message',
			attrs: { id: 'PROMPT_9', from: OWN_PHONE, recipient: BOT, t: '1700000000', type: 'text' },
			content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([1, 2, 3]) }]
		}
		await withSocket(
			{
				decrypted: {
					deviceSentMessage: { destinationJid: BOT, message: { conversation: 'asked on the phone' } }
				}
			},
			async ({ sock }) => {
				const { upserts, nodes } = await receive(sock, copy, upserted)

				expect(upserts.map(msg => [msg.key?.remoteJid, msg.key?.fromMe, msg.message?.conversation])).toEqual([
					[BOT, true, 'asked on the phone']
				])
				// as WhatsApp clients do: to the device it came from, naming the chat as recipient
				const receipt = nodes.find(node => node.tag === 'receipt')
				expect(receipt?.attrs).toMatchObject({ id: 'PROMPT_9', to: OWN_PHONE, recipient: BOT, type: 'sender' })
			}
		)
	})
})

describe('inline @Meta AI in a 1:1 chat', () => {
	it('sends peer devices the chat message and attaches an invoked <bot> node with botMessageSecret', async () => {
		await withSocket({ encryptType: jid => (jid === BOT ? 'pkmsg' : 'msg') }, async ({ sock, encrypted }) => {
			const sent = await sock.sendMessage(
				PEER_LID,
				{
					text: '@867051314767696 what is 2+2?',
					mentions: [BOT]
				},
				{
					quoted: {
						key: { remoteJid: PEER_LID, fromMe: false, id: 'PEER_MSG_1' },
						message: { conversation: 'private chat text' }
					}
				}
			)

			const secret = sent?.message?.messageContextInfo?.messageSecret
			expect(secret?.length).toBe(32)
			expect(sent?.message?.messageContextInfo?.botMetadata?.personaId).toBe('867051314767696$760019659443059')
			expect(sent?.message?.messageContextInfo?.botMessageSecret).toBeUndefined()

			// Peer receives messageSecret, original mention token, and original quoted message
			const toPeer = encrypted.find(item => item.jid === PEER_LID)
			expect(toPeer).toBeDefined()
			const peerMsg = decodePadded(toPeer!.data)
			expect(peerMsg.extendedTextMessage?.text).toBe('@867051314767696 what is 2+2?')
			expect(peerMsg.extendedTextMessage?.contextInfo?.quotedMessage?.conversation).toBe('private chat text')
			expect(Buffer.from(peerMsg.messageContextInfo!.messageSecret!)).toEqual(Buffer.from(secret!))
			expect(peerMsg.messageContextInfo?.botMessageSecret).toBeUndefined()

			// Bot receives derived botMessageSecret, no raw messageSecret, @Meta AI label, and stripped private quote
			const toBot = encrypted.find(item => item.jid === BOT)
			expect(toBot).toBeDefined()
			const botMsg = decodePadded(toBot!.data)
			expect(botMsg.extendedTextMessage?.text).toBe('@Meta AI what is 2+2?')
			expect(botMsg.extendedTextMessage?.contextInfo?.quotedMessage).toBeUndefined()
			expect(botMsg.messageContextInfo?.messageSecret).toBeUndefined()
			expect(Buffer.from(botMsg.messageContextInfo!.botMessageSecret!)).toEqual(
				Buffer.from(deriveBotMessageSecret(secret!))
			)

			// Stanza puts human devices in <participants> and bot in <bot agent_engagement_type="invoked">
			const stanza = (await sentNodes()).find(node => node.tag === 'message')
			expect(stanza?.attrs.to).toBe(PEER_LID)
			const participants = getAllBinaryNodeChildren(getBinaryNodeChild(stanza, 'participants')!).map(
				node => node.attrs.jid
			)
			expect(participants).toEqual(expect.arrayContaining([PEER_LID, ME_LID_BARE]))
			expect(participants).not.toContain(BOT)

			const botNode = getBinaryNodeChild(stanza, 'bot')
			expect(botNode?.attrs).toEqual({ agent_engagement_type: 'invoked' })
			const botTo = getBinaryNodeChild(botNode, 'to')
			expect(botTo?.attrs.jid).toBe(BOT)
			const botEnc = getBinaryNodeChild(botTo, 'enc')
			expect(botEnc?.attrs).toMatchObject({ v: '2', type: 'pkmsg' })
			expect(botEnc?.attrs.phash).toBeUndefined()
			expect(getBinaryNodeChild(stanza, 'device-identity')).toBeDefined()

			// Inbound inline reply decrypts directly from the secret stored on send and sends an <ack>
			const replyStanza: BinaryNode = {
				tag: 'message',
				attrs: { id: 'INLINE_REPLY_1', from: BOT, t: '1700000010', type: 'text' },
				content: [
					{
						tag: 'meta',
						attrs: { target_id: sent!.key.id!, target_chat_jid: PEER_LID, target_sender_jid: ME_LID_BARE }
					},
					{ tag: 'bot', attrs: { edit: 'first' } },
					{
						tag: 'enc',
						attrs: { v: '2', type: 'msmsg' },
						content: makeMsmsgEnvelope({ conversation: '4' }, secret!, 'INLINE_REPLY_1', ME_LID_BARE)
					}
				]
			}
			const received = await receive(sock, replyStanza, upserted)
			expect(received.upserts).toHaveLength(1)
			expect(received.upserts[0]?.key).toMatchObject({
				remoteJid: PEER_LID,
				participant: BOT,
				fromMe: false,
				id: 'INLINE_REPLY_1'
			})
			expect(received.upserts[0]?.message?.conversation).toBe('4')
			expect(received.nodes.find(node => node.tag === 'ack')?.attrs).toMatchObject({
				id: 'INLINE_REPLY_1',
				to: BOT,
				recipient: PEER_LID,
				class: 'message',
				type: 'text'
			})
			expect(received.nodes.some(node => node.tag === 'receipt')).toBe(false)

			// Streamed edit of the inline reply updates the first reply in PEER_LID
			const editStanza: BinaryNode = {
				tag: 'message',
				attrs: { id: 'INLINE_REPLY_2', from: BOT, t: '1700000011', type: 'text' },
				content: [
					{
						tag: 'meta',
						attrs: { target_id: sent!.key.id!, target_chat_jid: PEER_LID, target_sender_jid: ME_LID_BARE }
					},
					{ tag: 'bot', attrs: { edit: 'last', edit_target_id: 'INLINE_REPLY_1' } },
					{
						tag: 'enc',
						attrs: { v: '2', type: 'msmsg' },
						content: makeMsmsgEnvelope(
							{
								protocolMessage: {
									type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
									key: { id: 'INLINE_REPLY_1', remoteJid: PEER_LID, fromMe: false },
									editedMessage: { conversation: '2 + 2 = 4' },
									timestampMs: 1700000011000
								}
							},
							secret!,
							'INLINE_REPLY_1',
							ME_LID_BARE
						)
					}
				]
			}
			const edited = await receive(sock, editStanza, updated)
			expect(edited.updates).toHaveLength(1)
			expect(edited.updates[0]?.key).toMatchObject({
				remoteJid: PEER_LID,
				participant: BOT,
				fromMe: false,
				id: 'INLINE_REPLY_1'
			})
			expect(edited.updates[0]?.update.message?.editedMessage?.message?.conversation).toBe('2 + 2 = 4')
		})
	})

	it('gives the bot the message patchMessageBeforeSending returns for it', async () => {
		const redact: SocketConfig['patchMessageBeforeSending'] = message =>
			message.extendedTextMessage
				? { extendedTextMessage: { ...message.extendedTextMessage, text: 'redacted' } }
				: message
		await withSocket({ config: { patchMessageBeforeSending: redact } }, async ({ sock, encrypted }) => {
			const sent = await sock.sendMessage(PEER_LID, { text: '@867051314767696 secret', mentions: [BOT] })
			const botMsg = decodePadded(encrypted.find(item => item.jid === BOT)!.data)
			expect(botMsg.extendedTextMessage?.text).toBe('redacted')
			// the reply still has to be decryptable
			expect(Buffer.from(botMsg.messageContextInfo!.botMessageSecret!)).toEqual(
				Buffer.from(deriveBotMessageSecret(sent!.message!.messageContextInfo!.messageSecret!))
			)
		})
	})

	it('derives the bot secret from the stored one when the patch changes it', async () => {
		const replaceSecret: SocketConfig['patchMessageBeforeSending'] = message => ({
			...message,
			messageContextInfo: { ...message.messageContextInfo, messageSecret: Buffer.alloc(32, 9) }
		})
		await withSocket({ config: { patchMessageBeforeSending: replaceSecret } }, async ({ sock, encrypted }) => {
			const sent = await sock.sendMessage(PEER_LID, { text: '@867051314767696 hi', mentions: [BOT] })
			const botMsg = decodePadded(encrypted.find(item => item.jid === BOT)!.data)
			expect(Buffer.from(botMsg.messageContextInfo!.botMessageSecret!)).toEqual(
				Buffer.from(deriveBotMessageSecret(sent!.message!.messageContextInfo!.messageSecret!))
			)
		})
	})

	it('derives the bot secret from the stored one when the patch deletes it in place', async () => {
		const deleteSecret: SocketConfig['patchMessageBeforeSending'] = message => {
			delete message.messageContextInfo?.messageSecret
			return message
		}

		await withSocket({ config: { patchMessageBeforeSending: deleteSecret } }, async ({ sock, encrypted }) => {
			const messageSecret = Buffer.alloc(32, 7)
			await sock.relayMessage(
				PEER_LID,
				{
					extendedTextMessage: { text: '@867051314767696 hi', contextInfo: { mentionedJid: [BOT] } },
					messageContextInfo: { messageSecret }
				},
				{}
			)
			const botMsg = decodePadded(encrypted.find(item => item.jid === BOT)!.data)
			expect(Buffer.from(botMsg.messageContextInfo!.botMessageSecret!)).toEqual(
				Buffer.from(deriveBotMessageSecret(messageSecret))
			)
		})
	})

	it('still sends to the chat when the patch throws for the bot copy', async () => {
		const failForBot: SocketConfig['patchMessageBeforeSending'] = (message, recipients) => {
			if (recipients?.includes(BOT)) throw new Error('no bots')
			return message
		}

		await withSocket({ config: { patchMessageBeforeSending: failForBot } }, async ({ sock, encrypted }) => {
			await sock.sendMessage(PEER_LID, { text: '@867051314767696 hi', mentions: [BOT] })
			expect(encrypted.some(item => item.jid === PEER_LID)).toBe(true)
			const stanza = (await sentNodes()).find(node => node.tag === 'message')
			expect(getBinaryNodeChild(stanza, 'bot')).toBeUndefined()
		})
	})

	it('sends no bot copy when a per-recipient patch leaves the bot out', async () => {
		const skipBots: SocketConfig['patchMessageBeforeSending'] = (message, recipients) =>
			(recipients ?? []).filter(jid => jid !== BOT).map(recipientJid => ({ ...message, recipientJid }))
		await withSocket({ config: { patchMessageBeforeSending: skipBots } }, async ({ sock, encrypted }) => {
			await sock.sendMessage(PEER_LID, { text: '@867051314767696 hi', mentions: [BOT] })
			expect(encrypted.some(item => item.jid === PEER_LID)).toBe(true)
			expect(encrypted.some(item => item.jid === BOT)).toBe(false)
			const stanza = (await sentNodes()).find(node => node.tag === 'message')
			expect(getBinaryNodeChild(stanza, 'bot')).toBeUndefined()
		})
	})

	it.each([PEER_LID, GROUP_JID])('sends no bot copy to %s when the patch removes the mention', async chat => {
		const dropMentions: SocketConfig['patchMessageBeforeSending'] = message => ({
			...message,
			extendedTextMessage: {
				...message.extendedTextMessage,
				contextInfo: { ...message.extendedTextMessage?.contextInfo, mentionedJid: [] }
			}
		})
		await withSocket({ config: { patchMessageBeforeSending: dropMentions } }, async ({ sock, encrypted }) => {
			await sock.sendMessage(chat, { text: '@867051314767696 hi', mentions: [BOT] })
			expect(encrypted.some(item => item.jid === BOT)).toBe(false)
			const stanza = (await sentNodes()).find(node => node.tag === 'message')
			expect(stanza).toBeDefined()
			expect(getBinaryNodeChild(stanza, 'bot')).toBeUndefined()
		})
	})

	it.each([PEER_LID, GROUP_JID])('keeps an in-place bot patch out of the message sent to %s', async chat => {
		const redactForBot: SocketConfig['patchMessageBeforeSending'] = (message, recipients) => {
			if (recipients?.includes(BOT)) message.extendedTextMessage!.text = 'redacted'
			return message
		}

		await withSocket({ config: { patchMessageBeforeSending: redactForBot } }, async ({ sock, encrypted }) => {
			const sent = await sock.sendMessage(chat, { text: '@867051314767696 hi', mentions: [BOT] })
			const botMsg = decodePadded(encrypted.find(item => item.jid === BOT)!.data)
			expect(botMsg.extendedTextMessage?.text).toBe('redacted')
			expect(sent?.message?.extendedTextMessage?.text).toBe('@867051314767696 hi')
		})
	})

	const inlineReply = (meta: Record<string, string>): BinaryNode => ({
		tag: 'message',
		attrs: { id: 'INLINE_REPLY_9', from: BOT, t: '1700000010', type: 'text' },
		content: [
			{ tag: 'meta', attrs: { target_id: 'PROMPT_9', target_sender_jid: ME_LID_BARE, ...meta } },
			{ tag: 'bot', attrs: { edit: 'full' } },
			{
				tag: 'enc',
				attrs: { v: '2', type: 'msmsg' },
				content: makeMsmsgEnvelope({ conversation: 'hello' }, SECRET, 'INLINE_REPLY_9', ME_LID_BARE)
			}
		]
	})

	it.each(['LID', 'PN'])('finds a prompt stored only under the %s of the chat', async form => {
		const peerPn = '15550009999@s.whatsapp.net'
		const storedUnder = form === 'LID' ? PEER_LID : peerPn
		await withSocket(
			{
				getMessage: async key =>
					key.remoteJid === storedUnder
						? { conversation: 'prompt', messageContextInfo: { messageSecret: SECRET } }
						: undefined
			},
			async ({ sock }) => {
				const reply = inlineReply({ target_chat_jid: peerPn, target_chat_jid_lid: PEER_LID })
				const { upserts } = await receive(sock, reply, r => upserted(r) || acked(r))
				expect(upserts.map(msg => msg.message?.conversation)).toEqual(['hello'])
			}
		)
	})

	it.each([
		['the bot', BOT],
		['the chat', PEER_LID]
	])('drops an inline reply when %s is ignored', async (_, ignored) => {
		const lookups: proto.IMessageKey[] = []
		await withSocket(
			{
				getMessage: async key => {
					lookups.push(key)
					return { conversation: 'prompt', messageContextInfo: { messageSecret: SECRET } }
				},
				config: { shouldIgnoreJid: jid => jid === ignored }
			},
			async ({ sock }) => {
				const { upserts, nodes } = await receive(sock, inlineReply({ target_chat_jid: PEER_LID }), acked)
				expect(upserts).toHaveLength(0)
				expect(lookups).toHaveLength(0)
				expect(nodes.find(node => node.tag === 'ack')?.attrs.error).toBeUndefined()
			}
		)
	})

	it('leaves a normal 1:1 message completely unchanged on the wire', async () => {
		await withSocket({}, async ({ sock, encrypted }) => {
			await sock.sendMessage(PEER_LID, {
				text: '@222222222222222 hello',
				mentions: [PEER_LID]
			})

			expect(encrypted.some(item => item.jid === BOT)).toBe(false)
			const peerMsg = decodePadded(encrypted.find(item => item.jid === PEER_LID)!.data)
			expect(peerMsg.messageContextInfo?.botMetadata).toBeUndefined()
			expect(peerMsg.messageContextInfo?.botMessageSecret).toBeUndefined()

			const stanza = (await sentNodes()).find(node => node.tag === 'message')
			expect(getBinaryNodeChild(stanza, 'bot')).toBeUndefined()
		})
	})
})

describe('inline @Meta AI in a group chat', () => {
	it('sends group skmsg without sharing sender key with the bot and attaches an invoked <bot> node', async () => {
		await withSocket(
			{
				encryptType: jid => (jid === BOT ? 'pkmsg' : 'msg'),
				// Even if a bot appears in group metadata, it must never receive the group sender key
				groupParticipants: [
					{ id: ME_LID_BARE, admin: null },
					{ id: PEER_LID, admin: null },
					{ id: BOT, admin: null }
				]
			},
			async ({ sock, encrypted, groupEncrypted }) => {
				const sent = await sock.sendMessage(GROUP_JID, {
					text: '@867051314767696 summarize this',
					mentions: [BOT]
				})

				const secret = sent?.message?.messageContextInfo?.messageSecret
				expect(secret?.length).toBe(32)
				expect(sent?.message?.messageContextInfo?.botMetadata?.personaId).toBe('867051314767696$760019659443059')

				// Group skmsg carries messageSecret, no botMessageSecret
				expect(groupEncrypted).toHaveLength(1)
				const groupMsg = decodePadded(groupEncrypted[0]!.data)
				expect(Buffer.from(groupMsg.messageContextInfo!.messageSecret!)).toEqual(Buffer.from(secret!))
				expect(groupMsg.messageContextInfo?.botMessageSecret).toBeUndefined()

				// Bot pairwise copy carries derived botMessageSecret, no raw messageSecret, and no SKDM
				const toBot = encrypted.filter(item => item.jid === BOT)
				expect(toBot).toHaveLength(1)
				const botMsg = decodePadded(toBot[0]!.data)
				expect(botMsg.senderKeyDistributionMessage).toBeUndefined()
				expect(botMsg.messageContextInfo?.messageSecret).toBeUndefined()
				expect(Buffer.from(botMsg.messageContextInfo!.botMessageSecret!)).toEqual(
					Buffer.from(deriveBotMessageSecret(secret!))
				)
				expect(botMsg.extendedTextMessage?.text).toBe('@Meta AI summarize this')

				// Stanza carries skmsg, SKDM participants (without bot), <bot agent_engagement_type="invoked">, and <device-identity>
				const stanza = (await sentNodes()).find(node => node.tag === 'message')
				expect(stanza?.attrs.to).toBe(GROUP_JID)
				const skdmRecipients = getAllBinaryNodeChildren(getBinaryNodeChild(stanza, 'participants')!).map(
					node => node.attrs.jid
				)
				expect(skdmRecipients).toContain(PEER_LID)
				expect(skdmRecipients).not.toContain(BOT)

				const botNode = getBinaryNodeChild(stanza, 'bot')
				expect(botNode?.attrs).toEqual({ agent_engagement_type: 'invoked' })
				const botTo = getBinaryNodeChild(botNode, 'to')
				expect(botTo?.attrs.jid).toBe(BOT)
				expect(getBinaryNodeChild(botTo, 'enc')?.attrs).toEqual({ v: '2', type: 'pkmsg' })
				expect(getBinaryNodeChild(stanza, 'device-identity')).toBeDefined()

				// Inbound group bot reply decrypts from stored secret and acknowledges with group <ack>
				const replyStanza: BinaryNode = {
					tag: 'message',
					attrs: { id: 'GRP_REPLY_1', from: GROUP_JID, participant: BOT, t: '1700000020', type: 'text' },
					content: [
						{ tag: 'meta', attrs: { target_id: sent!.key.id!, target_sender_jid: ME_LID_BARE } },
						{ tag: 'bot', attrs: { edit: 'first' } },
						{
							tag: 'enc',
							attrs: { v: '2', type: 'msmsg' },
							content: makeMsmsgEnvelope({ conversation: 'Summary:' }, secret!, 'GRP_REPLY_1', ME_LID_BARE)
						}
					]
				}
				const received = await receive(sock, replyStanza, upserted)
				expect(received.upserts).toHaveLength(1)
				expect(received.upserts[0]?.key).toMatchObject({
					remoteJid: GROUP_JID,
					participant: BOT,
					fromMe: false,
					id: 'GRP_REPLY_1'
				})
				expect(received.upserts[0]?.message?.conversation).toBe('Summary:')
				expect(received.nodes.find(node => node.tag === 'ack')?.attrs).toMatchObject({
					id: 'GRP_REPLY_1',
					to: GROUP_JID,
					participant: BOT,
					class: 'message',
					type: 'text'
				})
				expect(received.nodes.some(node => node.tag === 'receipt')).toBe(false)

				// Streamed edit of the group bot reply updates GRP_REPLY_1
				const editStanza: BinaryNode = {
					tag: 'message',
					attrs: { id: 'GRP_REPLY_2', from: GROUP_JID, participant: BOT, t: '1700000021', type: 'text' },
					content: [
						{ tag: 'meta', attrs: { target_id: sent!.key.id!, target_sender_jid: ME_LID_BARE } },
						{ tag: 'bot', attrs: { edit: 'inner', edit_target_id: 'GRP_REPLY_1' } },
						{
							tag: 'enc',
							attrs: { v: '2', type: 'msmsg' },
							content: makeMsmsgEnvelope(
								{
									protocolMessage: {
										type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
										key: { id: 'GRP_REPLY_1', remoteJid: GROUP_JID, fromMe: false },
										editedMessage: { conversation: 'Summary: everything is on track.' },
										timestampMs: 1700000021000
									}
								},
								secret!,
								'GRP_REPLY_1',
								ME_LID_BARE
							)
						}
					]
				}
				const edited = await receive(sock, editStanza, updated)
				expect(edited.updates).toHaveLength(1)
				expect(edited.updates[0]?.key).toMatchObject({
					remoteJid: GROUP_JID,
					participant: BOT,
					fromMe: false,
					id: 'GRP_REPLY_1'
				})
				expect(edited.updates[0]?.update.message?.editedMessage?.message?.conversation).toBe(
					'Summary: everything is on track.'
				)
			}
		)
	})

	it("decrypts a group bot reply to another participant's prompt using their stored messageSecret", async () => {
		await withSocket({}, async ({ sock }) => {
			sock.messageSecretStore.remember(
				{ remoteJid: GROUP_JID, fromMe: false, id: 'PEER_PROMPT_1', participant: PEER_LID },
				{ conversation: '@Meta AI hi', messageContextInfo: { messageSecret: SECRET } }
			)

			const replyStanza: BinaryNode = {
				tag: 'message',
				attrs: { id: 'GRP_PEER_REPLY_1', from: GROUP_JID, participant: BOT, t: '1700000030', type: 'text' },
				content: [
					{ tag: 'meta', attrs: { target_id: 'PEER_PROMPT_1', target_sender_jid: PEER_LID } },
					{
						tag: 'enc',
						attrs: { v: '2', type: 'msmsg' },
						content: makeMsmsgEnvelope({ conversation: 'Hi Alice!' }, SECRET, 'GRP_PEER_REPLY_1', PEER_LID)
					}
				]
			}
			const received = await receive(sock, replyStanza, upserted)
			expect(received.upserts).toHaveLength(1)
			expect(received.upserts[0]?.message?.conversation).toBe('Hi Alice!')
		})
	})

	it('leaves a normal group message completely unchanged on the wire', async () => {
		await withSocket({}, async ({ sock, encrypted, groupEncrypted }) => {
			await sock.sendMessage(GROUP_JID, {
				text: '@222222222222222 hello group',
				mentions: [PEER_LID]
			})

			expect(encrypted.some(item => item.jid === BOT)).toBe(false)
			const groupMsg = decodePadded(groupEncrypted[0]!.data)
			expect(groupMsg.messageContextInfo?.botMetadata).toBeUndefined()
			expect(groupMsg.messageContextInfo?.botMessageSecret).toBeUndefined()

			const stanza = (await sentNodes()).find(node => node.tag === 'message')
			expect(getBinaryNodeChild(stanza, 'bot')).toBeUndefined()
		})
	})
})
