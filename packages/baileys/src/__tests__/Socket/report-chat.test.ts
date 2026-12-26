import { jest } from '@jest/globals'
import { proto } from 'protococktail'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { GroupMetadata, ReportChatOptions, SocketConfig, WAMessage, WAMessageKey } from '../../Types'
import { type BinaryNode, decodeBinaryNode, getBinaryNodeChildren, S_WHATSAPP_NET } from '../../WABinary'

/** every node the socket sent, decoded */
const sent: BinaryNode[] = []

class FakeSocketClient extends AbstractSocketClient {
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
		cb?.()
		if (typeof data !== 'string') {
			void decodeBinaryNode(Buffer.from(data))
				.then(node => {
					sent.push(node)
				})
				.catch(() => {})
		}

		return true
	}
}

let nextFrames: BinaryNode[] = []

jest.unstable_mockModule('../../Utils/noise-handler', () => ({
	verifyNoiseCertificateChain: () => {},
	makeNoiseHandler: () => ({
		encodeFrame: (data: Uint8Array) => data,
		encrypt: (data: Uint8Array) => data,
		processHandshake: async () => new Uint8Array(),
		finishInit: async () => {},
		decodeFrame: async (_data: Uint8Array, onFrame: (frame: BinaryNode) => void) => {
			for (const frame of nextFrames.splice(0)) onFrame(frame)
		}
	})
}))

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { makeSession } = await import('../TestUtils/session')

const settle = (ms = 100) => new Promise(resolve => setTimeout(resolve, ms))

const PERSON = '200000000000001@lid'
const PERSON_PN = '12345678901@s.whatsapp.net'
const GROUP = '120363000000000001@g.us'
const BAD_REQUEST = { output: { statusCode: 400 } }

let clear: () => void | Promise<void>
let sock: ReturnType<typeof makeWASocket>
const start = async (config: Partial<SocketConfig> = {}) => {
	const session = await makeSession()
	clear = session.clear
	session.state.creds.me = { id: '15550000001:1@s.whatsapp.net', name: 'Test User' }
	sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		auth: session.state,
		markOnlineOnConnect: false,
		fireInitQueries: false,
		...config
	})
}

beforeEach(() => start())
afterEach(async () => {
	sent.length = 0
	await sock.end(undefined)
	await clear()
})

const message = (content: proto.IMessage | undefined, key: Partial<WAMessageKey> = {}): WAMessage => ({
	key: { remoteJid: PERSON, id: 'MSG1', fromMe: false, ...key },
	messageTimestamp: 1700000000,
	message: content
})

/** reports a chat, answers with `reply` and returns the request with the result */
const report = async (jid: string, options: ReportChatOptions, reply: BinaryNode[] = [], type = 'result') => {
	const result = sock.reportChat(jid, options)
	result.catch(() => {})
	await settle(30)
	const request = sent.find(({ attrs }) => attrs.xmlns === 'spam')
	if (request) {
		nextFrames = [{ tag: 'iq', attrs: { id: request.attrs.id!, type, from: S_WHATSAPP_NET }, content: reply }]
		sock.ws.emit('message', Buffer.alloc(0))
	}

	return { request, result }
}

const reportedMessages = (request: BinaryNode | undefined) => {
	const [list] = getBinaryNodeChildren(request, 'spam_list')
	return getBinaryNodeChildren(list, 'message')
}

const reportedContent = (node: BinaryNode | undefined) => {
	const [raw] = getBinaryNodeChildren(node, 'raw')
	return proto.Message.decode(raw!.content as Uint8Array)
}

describe('reportChat', () => {
	it('sends the chosen message of a person, without its secret, and blocks nobody', async () => {
		const { request, result } = await report(
			PERSON,
			{
				messages: [
					message({
						conversation: 'win a prize',
						messageContextInfo: { messageSecret: Buffer.alloc(32, 1), deviceListMetadataVersion: 2 }
					})
				]
			},
			[{ tag: 'report', attrs: { id: 'REPORT1' } }]
		)

		await expect(result).resolves.toEqual({ reportId: 'REPORT1' })
		expect(request).toEqual({
			tag: 'iq',
			attrs: { id: expect.any(String), to: S_WHATSAPP_NET, type: 'set', xmlns: 'spam' },
			content: [
				{
					tag: 'spam_list',
					attrs: { spam_flow: 'account_info_report', jid: PERSON },
					content: [
						{
							tag: 'message',
							attrs: { from: PERSON, t: '1700000000', id: 'MSG1', type: 'text' },
							content: [{ tag: 'raw', attrs: { v: '2', local_message_type: '8' }, content: expect.any(Uint8Array) }]
						}
					]
				}
			]
		})
		expect(proto.Message.toObject(reportedContent(reportedMessages(request)[0]))).toEqual({
			conversation: 'win a prize'
		})
		// the report is all it sends
		expect(sent).toHaveLength(1)
	})

	it('names the author and the group, and removes the sender key', async () => {
		await sock.end(undefined)
		await clear()
		await start({ cachedGroupMetadata: async () => ({ subject: 'Example group' }) as GroupMetadata })
		const image = message(
			{
				imageMessage: { mimetype: 'image/jpeg', caption: 'look' },
				senderKeyDistributionMessage: { groupId: GROUP, axolotlSenderKeyDistributionMessage: Buffer.alloc(64, 2) }
			},
			{ remoteJid: GROUP, participant: '200000000000002:3@lid' }
		)

		const { request, result } = await report(GROUP, { messages: [image] })

		await expect(result).resolves.toEqual({})
		const [list] = getBinaryNodeChildren(request, 'spam_list')
		expect(list!.attrs).toEqual({ spam_flow: 'group_info_report', jid: GROUP, subject: 'Example group' })
		const [node] = reportedMessages(request)
		expect(node!.attrs).toEqual({
			from: GROUP,
			participant: '200000000000002@lid',
			participant_type: 'original_sender',
			t: '1700000000',
			id: 'MSG1',
			type: 'media'
		})
		expect(getBinaryNodeChildren(node, 'raw')[0]!.attrs).toEqual({
			v: '2',
			mediatype: 'image',
			local_message_type: '23'
		})
		expect(reportedContent(node).senderKeyDistributionMessage).toBeFalsy()
	})

	it('takes out secrets and quoted messages at any depth, and keeps what shows the reported media', async () => {
		const secret = Buffer.alloc(32, 7)
		const contextInfo: proto.IContextInfo = {
			isForwarded: true,
			forwardingScore: 3,
			stanzaId: 'QUOTED',
			participant: '200000000000003@lid',
			quotedMessage: { conversation: 'something private' }
		}
		const image = { mimetype: 'image/jpeg', mediaKey: Buffer.alloc(32, 1), fileLength: 5, contextInfo }
		const { request } = await report(PERSON, {
			messages: [
				message({
					ephemeralMessage: {
						message: {
							viewOnceMessageV2: { message: { imageMessage: image, messageContextInfo: { messageSecret: secret } } },
							messageContextInfo: { messageSecret: secret }
						}
					}
				}),
				message({ pollCreationMessageV3: { name: 'Q', encKey: secret, options: [{ optionName: 'A' }], contextInfo } }),
				message({ interactiveMessage: { header: { imageMessage: image }, body: { text: 'Buy' }, contextInfo } })
			]
		})

		const reported = reportedMessages(request)
		for (const node of reported) {
			const bytes = Buffer.from(getBinaryNodeChildren(node, 'raw')[0]!.content as Uint8Array)
			expect(bytes.includes(secret)).toBe(false)
			expect(bytes.includes('something private')).toBe(false)
			expect(bytes.includes('QUOTED')).toBe(false)
		}

		const [photo, poll, interactive] = reported.map(node => proto.Message.toObject(reportedContent(node)))
		const context = expect.objectContaining({ isForwarded: true, forwardingScore: 3 })
		expect(photo).toEqual({
			imageMessage: expect.objectContaining({ mediaKey: image.mediaKey, mimetype: 'image/jpeg', contextInfo: context })
		})
		expect(poll).toEqual({
			pollCreationMessageV3: expect.objectContaining({ name: 'Q', contextInfo: context })
		})
		expect(interactive!.interactiveMessage).toMatchObject({ body: { text: 'Buy' }, contextInfo: context })
		// what the caller passed stays as it was
		expect(contextInfo.quotedMessage).toEqual({ conversation: 'something private' })
	})

	it('marks polls and edited messages', async () => {
		const { request } = await report(PERSON, {
			messages: [
				message({ pollCreationMessageV3: { name: 'Q', options: [{ optionName: 'A' }] } }),
				message({ editedMessage: { message: { conversation: 'new text' } } }, { id: 'MSG2' })
			]
		})

		const [poll, edited] = reportedMessages(request)
		expect(poll!.attrs.type).toBe('poll')
		expect(getBinaryNodeChildren(poll, 'meta')).toEqual([
			{ tag: 'meta', attrs: { polltype: 'creation', contenttype: 'text' } }
		])
		expect(edited!.attrs).toMatchObject({ id: 'MSG2', edit: '1', type: 'text' })
		expect(reportedContent(edited).conversation).toBe('new text')
	})

	it('hides one-time codes of templates and payment details of buttons', async () => {
		const template: proto.Message.ITemplateMessage = {
			hydratedTemplate: {
				hydratedContentText: '123456 is your code',
				hydratedButtons: [
					{ urlButton: { displayText: 'Copy', url: 'https://www.whatsapp.com/otp/code/?otp_type=COPY&code=otp123456' } }
				]
			}
		}
		const paramsJson = JSON.stringify({ reference_id: 'R1', total_amount: { value: 1 }, currency: 'BRL' })
		const { request } = await report(PERSON, {
			messages: [
				message({ templateMessage: template }),
				message({ buttonsMessage: { contentText: 'Pay', buttons: [{ nativeFlowInfo: { name: 'pay', paramsJson } }] } })
			]
		})

		const [code, payment] = reportedMessages(request).map(reportedContent)
		expect(proto.Message.toObject(code!)).toEqual({ conversation: '<code> is your code' })
		expect(payment!.buttonsMessage!.buttons![0]!.nativeFlowInfo!.paramsJson).toBe('{"currency":"BRL"}')
	})

	it.each(['null', '[]', '1', '{'])('reports a button with the parameters %s', async paramsJson => {
		const { request, result } = await report(PERSON, {
			messages: [
				message({ buttonsMessage: { contentText: 'Pay', buttons: [{ nativeFlowInfo: { name: 'pay', paramsJson } }] } })
			]
		})

		await result
		const { buttonsMessage } = reportedContent(reportedMessages(request)[0])
		expect(buttonsMessage!.buttons![0]!.nativeFlowInfo!.paramsJson).toBe('{}')
	})

	it('reports a chat without any message when none is chosen', async () => {
		const { request } = await report(PERSON_PN, { messages: [] })

		expect(getBinaryNodeChildren(request, 'spam_list')[0]!.attrs).toEqual({
			spam_flow: 'account_info_report',
			jid: PERSON_PN
		})
		expect(reportedMessages(request)).toEqual([])
	})

	it('finds a message under the other address of the person', async () => {
		const { request } = await report(PERSON_PN, {
			messages: [message({ conversation: 'hi' }, { remoteJidAlt: PERSON_PN })]
		})

		expect(reportedMessages(request)[0]!.attrs.from).toBe(PERSON_PN)
	})

	it.each<[string, string, WAMessage[]]>([
		['your own message', PERSON, [message({ conversation: 'hi' }, { fromMe: true })]],
		['a message from another chat', PERSON, [message({ conversation: 'hi' }, { remoteJid: '200000000000009@lid' })]],
		[
			'a message of a group with the same number',
			PERSON,
			[message({ conversation: 'hi' }, { remoteJid: '200000000000001@g.us' })]
		],
		[
			'a message of a phone number equal to the LID',
			PERSON,
			[message({ conversation: 'hi' }, { remoteJid: '200000000000001@s.whatsapp.net' })]
		],
		['a message without content', PERSON, [message(undefined)]],
		['a reaction', PERSON, [message({ reactionMessage: { text: 'x' } })]],
		['too many messages', PERSON, Array.from({ length: 211 }, () => message({ conversation: 'hi' }))],
		['a channel', '120363000000000000@newsletter', []],
		['a status', 'status@broadcast', []]
	])('sends nothing for %s', async (_, jid, messages) => {
		const { request, result } = await report(jid, { messages })

		await expect(result).rejects.toMatchObject(BAD_REQUEST)
		expect(request).toBeUndefined()
	})

	it('sends nothing for a group message without its author', async () => {
		const { request, result } = await report(GROUP, {
			subject: 'Example group',
			messages: [message({ conversation: 'hi' }, { remoteJid: GROUP })]
		})

		await expect(result).rejects.toMatchObject(BAD_REQUEST)
		expect(request).toBeUndefined()
	})

	it('checks the messages of a group before it asks for its name', async () => {
		const { result } = await report(GROUP, { messages: [message({ conversation: 'hi' }, { remoteJid: GROUP })] })

		await expect(result).rejects.toMatchObject(BAD_REQUEST)
		expect(sent).toEqual([])
	})

	it("passes on WhatsApp's refusal and does not try again", async () => {
		const { result } = await report(
			PERSON,
			{ messages: [] },
			[{ tag: 'error', attrs: { code: '429', text: 'rate-overlimit' } }],
			'error'
		)

		await expect(result).rejects.toMatchObject({ message: 'rate-overlimit', data: 429 })
		expect(sent).toHaveLength(1)
	})
})
