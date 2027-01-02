import { Boom } from '@hapi/boom'
import { jest } from '@jest/globals'
import P from 'pino'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { CacheStore, WAMessage, WAMessageKey } from '../../Types'
import { NO_MESSAGE_FOUND_ERROR_TEXT } from '../../Utils/decode-wa-message.js'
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

const { DEFAULT_CONNECTION_CONFIG, PLACEHOLDER_MAX_AGE_SECONDS } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { initAuthCreds } = await import('../../Utils/auth-utils')
const { encodeWAMessage, unixTimestampSeconds } = await import('../../Utils/generics')
const { addPlaceholderRequest } = await import('../../Utils/placeholder-requests')
const { default: processMessage } = await import('../../Utils/process-message')
const { decodeBinaryNode, jidNormalizedUser } = await import('../../WABinary')
const { proto } = await import('../../../WAProto/index.js')

const ME_PN = '15550000001:4@s.whatsapp.net'
const ME_LID = '100000000000001:4@lid'
const CONTACT = '200000000000002:2@lid'

const decodeSentFrame = async (frame: Uint8Array): Promise<BinaryNode> => {
	for (const introSize of [0, 4]) {
		const length = (frame[introSize]! << 16) | (frame[introSize + 1]! << 8) | frame[introSize + 2]!
		if (length === frame.length - introSize - 3) {
			return decodeBinaryNode(Buffer.from(frame.subarray(introSize + 3)))
		}
	}

	throw new Error('unrecognised frame')
}

const makeMapCache = () => {
	const data = new Map<string, unknown>()
	const cache: CacheStore = {
		get: <T>(key: string) => data.get(key) as T | undefined,
		set: (key, value) => void data.set(key, value),
		del: key => void data.delete(key),
		flushAll: () => data.clear()
	}
	return { data, cache }
}

const setup = ({
	retryManager = true,
	enableAutoPlaceholderResend,
	decryptMessage,
	failPlaceholderCacheDel = false,
	placeholderCacheSet,
	placeholderCacheGet,
	sharedPlaceholderCache,
	msgRetryCounterCache
}: {
	retryManager?: boolean
	enableAutoPlaceholderResend?: boolean
	decryptMessage?: () => Promise<Uint8Array>
	failPlaceholderCacheDel?: boolean
	/** wraps the cache write, e.g. to hold it pending */
	placeholderCacheSet?: (write: () => Promise<void>) => Promise<void>
	/** wraps the cache read, e.g. to hold it pending */
	placeholderCacheGet?: (read: () => Promise<unknown>) => Promise<unknown>
	/** a cache shared with another socket, as a caller would pass it to both */
	sharedPlaceholderCache?: ReturnType<typeof makeMapCache>
	msgRetryCounterCache?: CacheStore
} = {}) => {
	const creds = initAuthCreds()
	creds.me = { id: ME_PN, lid: ME_LID, name: 'Me' }
	const { data: placeholderData, cache: mapCache } = sharedPlaceholderCache ?? makeMapCache()
	let placeholderResendCache: CacheStore = failPlaceholderCacheDel
		? { ...mapCache, del: async () => Promise.reject(new Error('cache unavailable')) }
		: mapCache
	if (placeholderCacheSet) {
		const base = placeholderResendCache
		placeholderResendCache = {
			...base,
			set: async (key, value) => placeholderCacheSet(async () => void (await base.set(key, value)))
		}
	}

	if (placeholderCacheGet) {
		const base = placeholderResendCache
		placeholderResendCache = {
			...base,
			get: async <T>(key: string) => (await placeholderCacheGet(async () => base.get<T>(key))) as T
		}
	}

	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		logger: P({ level: 'silent' }),
		markOnlineOnConnect: false,
		retryRequestDelayMs: 0,
		enableRecentMessageCache: retryManager,
		...(enableAutoPlaceholderResend !== undefined ? { enableAutoPlaceholderResend } : {}),
		placeholderResendCache,
		...(msgRetryCounterCache ? { msgRetryCounterCache } : {}),
		auth: { creds, keys: { get: async () => ({}), set: async () => {} } },
		makeSignalRepository: (auth, logger, pnFromLIDUSync) => ({
			...DEFAULT_CONNECTION_CONFIG.makeSignalRepository(auth, logger, pnFromLIDUSync),
			validateSession: async () => ({ exists: true }),
			encryptMessage: async () => ({ type: 'msg' as const, ciphertext: new Uint8Array([1, 2, 3]) }),
			...(decryptMessage ? { decryptMessage } : {})
		})
	})

	const ws = sock.ws as unknown as FakeSocketClient
	const sentNodes: BinaryNode[] = []
	const flushSent = async () => {
		while (sentNodes.length < ws.sent.length) {
			sentNodes.push(await decodeSentFrame(ws.sent[sentNodes.length]!))
		}

		return sentNodes
	}

	const peerMessages = async () =>
		(await flushSent()).filter(node => node.tag === 'message' && node.attrs.category === 'peer')

	const retryReceipts = async () =>
		(await flushSent()).filter(node => node.tag === 'receipt' && node.attrs.type === 'retry')

	const [handleMessage] = sock.ws.listeners('CB:message') as Array<(node: BinaryNode) => Promise<void>>

	return {
		sock,
		placeholderData,
		handleMessage: handleMessage!,
		peerMessages,
		retryReceipts,
		end: async () => {
			sock.messageRetryManager?.clear()
			await sock.end(undefined)
		}
	}
}

const unavailableMessage = (id: string, ageSeconds = 0): BinaryNode => ({
	tag: 'message',
	attrs: { from: CONTACT, id, type: 'text', t: String(unixTimestampSeconds() - ageSeconds) },
	content: [{ tag: 'unavailable', attrs: {} }]
})

const encryptedMessage = (id: string, { ageSeconds = 0, extraContent = [] as BinaryNode[] } = {}): BinaryNode => ({
	tag: 'message',
	attrs: {
		from: CONTACT,
		id,
		type: 'text',
		t: String(unixTimestampSeconds() - ageSeconds)
	},
	content: [{ tag: 'enc', attrs: { type: 'msg', v: '2' }, content: new Uint8Array([1, 2, 3]) }, ...extraContent]
})

describe('phone requests for messages with the same ID', () => {
	const ID = 'same-id'
	const GROUP = '120363000000000001@g.us'
	const ANNA = '200000000000011@lid'
	const ANNA_PN = '15550000011@s.whatsapp.net'
	const BEN = '200000000000012@lid'
	const BEN_PN = '15550000012@s.whatsapp.net'

	const inGroup = (node: BinaryNode, participant: string, attrs: Record<string, string> = {}): BinaryNode => ({
		...node,
		attrs: { ...node.attrs, from: GROUP, participant, ...attrs }
	})
	const missing = (participant: string, attrs?: Record<string, string>) =>
		inGroup(unavailableMessage(ID), participant, attrs)
	const keyOf = (participant?: string): WAMessageKey => ({ remoteJid: GROUP, id: ID, fromMe: false, participant })

	const start = (options?: Parameters<typeof setup>[0]) => {
		jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
		const client = setup(options)
		const received: WAMessage[] = []
		client.sock.ev.on('messages.upsert', ({ messages }) => {
			received.push(...messages.filter(({ message }) => message))
		})
		return {
			...client,
			/** author, name and text of each message that could be read */
			received: () =>
				received.map(({ key, pushName, message }) => [
					key.participant || key.remoteJid,
					pushName || undefined,
					message?.conversation
				]),
			wait: (ms: number) => jest.advanceTimersByTimeAsync(ms),
			answer: async (
				key: WAMessageKey,
				conversation: string | null,
				{ cache = client.sock.placeholderResendCache, requestId = 'request' } = {}
			) => {
				await processMessage(
					{
						key: { remoteJid: ME_PN, fromMe: true, id: `answer-${conversation}` },
						message: {
							protocolMessage: {
								type: proto.Message.ProtocolMessage.Type.PEER_DATA_OPERATION_REQUEST_RESPONSE_MESSAGE,
								peerDataOperationRequestResponseMessage: {
									stanzaId: requestId,
									peerDataOperationResult: [
										{
											placeholderMessageResendResponse: {
												webMessageInfoBytes: proto.WebMessageInfo.encode(
													conversation === null
														? {
																key,
																messageStubType: proto.WebMessageInfo.StubType.CIPHERTEXT,
																messageStubParameters: ['unavailable']
															}
														: { key, message: { conversation } }
												).finish()
											}
										}
									]
								}
							}
						}
					},
					{
						shouldProcessHistoryMsg: false,
						placeholderResendCache: cache,
						ev: client.sock.ev,
						creds: client.sock.authState.creds,
						keyStore: client.sock.authState.keys,
						signalRepository: client.sock.signalRepository,
						logger: P({ level: 'silent' }),
						options: {},
						getMessage: async () => undefined
					}
				)
				client.sock.ev.flush()
			}
		}
	}

	afterEach(() => {
		jest.useRealTimers()
	})

	it.each([true, false])(
		'keeps the phone ciphertext stub and cached group sender (pending update: %s)',
		async pending => {
			const client = start()
			try {
				await client.handleMessage(missing(ANNA, { notify: 'Anna' }))
				await client.wait(2_500)
				// Start from an empty buffer regardless of when the automatic flush timer ran.
				client.sock.ev.flush()
				if (pending) {
					client.sock.ev.buffer()
					client.sock.ev.emit('messages.update', [
						{ key: keyOf(ANNA), update: { messageStubParameters: [NO_MESSAGE_FOUND_ERROR_TEXT, 'request'] } }
					])
				}

				expect(client.sock.ev.isBuffering()).toBe(pending)
				const replies: WAMessage[] = []
				client.sock.ev.on('messages.upsert', ({ messages, requestId }) => {
					if (requestId === 'request') replies.push(...messages)
				})
				await client.answer(keyOf(ANNA), null)
				expect(replies).toMatchObject([
					{
						key: keyOf(ANNA),
						pushName: 'Anna',
						messageStubType: proto.WebMessageInfo.StubType.CIPHERTEXT,
						messageStubParameters: pending ? [NO_MESSAGE_FOUND_ERROR_TEXT, 'request'] : ['unavailable']
					}
				])
				expect(replies[0]?.message).toBeFalsy()
				expect(client.placeholderData.size).toBe(0)
			} finally {
				await client.end()
			}
		}
	)

	it('asks for the message of each sender and keeps the answers apart', async () => {
		const client = start()
		try {
			await client.handleMessage(missing(ANNA, { notify: 'Anna' }))
			await client.handleMessage(missing(BEN, { notify: 'Ben' }))
			await client.wait(2_500)
			expect(await client.peerMessages()).toHaveLength(2)
			expect(client.placeholderData.get(ID)).toMatchObject({ key: { participant: ANNA }, pushName: 'Anna' })

			await client.answer(keyOf(BEN), 'from Ben')
			expect(client.placeholderData.has(ID)).toBe(true)
			await client.answer(keyOf(ANNA), 'from Anna')
			expect(client.received()).toEqual([
				[BEN, 'Ben', 'from Ben'],
				[ANNA, 'Anna', 'from Anna']
			])
			expect(client.placeholderData.size).toBe(0)
		} finally {
			await client.end()
		}
	})

	it('asks for the message of each direct chat', async () => {
		const client = start()
		const direct = (from: string, notify: string): BinaryNode => {
			const node = unavailableMessage(ID)
			return { ...node, attrs: { ...node.attrs, from, notify } }
		}

		try {
			await client.handleMessage(direct(ANNA, 'Anna'))
			await client.handleMessage(direct(BEN, 'Ben'))
			await client.wait(2_500)
			expect(await client.peerMessages()).toHaveLength(2)
			await client.answer({ remoteJid: BEN, id: ID, fromMe: false }, 'from Ben')
			expect(client.received()).toEqual([[BEN, 'Ben', 'from Ben']])
		} finally {
			await client.end()
		}
	})

	it.each([true, false])('asks once for each message that can not be read (retryManager=%s)', async retryManager => {
		const client = start({ retryManager })
		try {
			for (const sender of [ANNA, BEN, ANNA]) {
				const retry = client.sock.sendRetryRequest(inGroup(encryptedMessage(ID), sender))
				await client.wait(6_000)
				await retry
			}

			expect(await client.peerMessages()).toHaveLength(2)
		} finally {
			await client.end()
		}
	})

	it.each([
		{ label: 'its own copy', sender: ANNA, asked: 0 },
		{ label: 'a message of another sender', sender: BEN, asked: 1 }
	])('asks $asked times when $label arrives first', async ({ sender, asked }) => {
		const client = start({ decryptMessage: async () => encodeWAMessage({ conversation: 'arrived' }) })
		try {
			await client.handleMessage(missing(ANNA))
			await client.handleMessage(inGroup(encryptedMessage(ID), sender))
			await client.wait(3_000)
			expect(await client.peerMessages()).toHaveLength(asked)
		} finally {
			await client.end()
		}
	})

	it.each([
		{ label: 'the phone number that the message named too', attrs: { participant_pn: ANNA_PN }, author: ANNA_PN },
		{ label: 'a phone number that the message did not name', attrs: {}, author: ANNA_PN },
		{ label: 'no author', attrs: {}, author: undefined }
	] as { label: string; attrs: Record<string, string>; author?: string }[])(
		'keeps the saved details when the answer has $label',
		async ({ attrs, author }) => {
			const client = start()
			try {
				await client.handleMessage(missing(ANNA, { notify: 'Anna', ...attrs }))
				await client.wait(2_500)
				await client.answer(keyOf(author), 'from Anna')
				expect(client.received()).toEqual([[ANNA, 'Anna', 'from Anna']])
				expect(client.placeholderData.size).toBe(0)
			} finally {
				await client.end()
			}
		}
	)

	it('finds the sender by phone number among two requests', async () => {
		const client = start()
		try {
			await client.handleMessage(missing(ANNA, { notify: 'Anna', participant_pn: ANNA_PN }))
			await client.handleMessage(missing(BEN, { notify: 'Ben', participant_pn: BEN_PN }))
			await client.wait(2_500)
			await client.answer(keyOf(BEN_PN), 'from Ben')
			expect(client.received()).toEqual([[BEN, 'Ben', 'from Ben']])
		} finally {
			await client.end()
		}
	})

	it('uses no saved details when it can not tell which of two requests was answered', async () => {
		const client = start()
		try {
			await client.handleMessage(missing(ANNA, { notify: 'Anna' }))
			await client.handleMessage(missing(BEN, { notify: 'Ben' }))
			await client.wait(2_500)
			await client.answer(keyOf(BEN_PN), 'from Ben')
			expect(client.received()).toEqual([[BEN_PN, undefined, 'from Ben']])
		} finally {
			await client.end()
		}
	})

	it.each([
		{ label: 'only phone numbers', anna: ANNA_PN, ben: BEN_PN },
		{ label: 'no author', anna: undefined, ben: undefined }
	])('finds each of two requests by its ID when the answers have $label', async ({ anna, ben }) => {
		const client = start()
		try {
			await client.handleMessage(missing(ANNA, { notify: 'Anna' }))
			await client.handleMessage(missing(BEN, { notify: 'Ben' }))
			await client.wait(2_500)
			const [first, second] = (await client.peerMessages()).map(({ attrs }) => attrs.id)
			await client.answer(keyOf(ben), 'from Ben', { requestId: second })
			await client.answer(keyOf(anna), 'from Anna', { requestId: first })
			expect(client.received()).toEqual([
				[BEN, 'Ben', 'from Ben'],
				[ANNA, 'Anna', 'from Anna']
			])
			expect(client.placeholderData.size).toBe(0)
		} finally {
			await client.end()
		}
	})

	it.each(['copy', 'answer'])('keeps the saved details after the %s of another message arrived', async arrived => {
		const client = start({ decryptMessage: async () => encodeWAMessage({ conversation: 'from Anna' }) })
		try {
			await client.handleMessage(missing(ANNA, { notify: 'Anna' }))
			if (arrived === 'copy') {
				await client.handleMessage(inGroup(encryptedMessage(ID), ANNA, { notify: 'Anna' }))
			}

			await client.wait(2_500)
			if (arrived === 'answer') await client.answer(keyOf(ANNA), 'from Anna')

			const request = client.sock.requestPlaceholderResend(keyOf(BEN), { key: keyOf(BEN), pushName: 'Ben' })
			await client.wait(2_500)
			await client.answer(keyOf(BEN_PN), 'from Ben', { requestId: await request })
			expect(client.received()).toEqual([
				[ANNA, 'Anna', 'from Anna'],
				[BEN, 'Ben', 'from Ben']
			])
			expect(client.placeholderData.size).toBe(0)
		} finally {
			await client.end()
		}
	})

	it('finds an entry from before a restart after a message of another sender', async () => {
		const client = start()
		client.placeholderData.set(ID, { key: keyOf(ANNA), pushName: 'Anna' })
		try {
			await client.handleMessage(missing(BEN, { notify: 'Ben' }))
			await client.wait(2_500)
			await client.answer(keyOf(BEN), 'from Ben')
			await client.answer(keyOf(ANNA), 'from Anna')
			expect(client.received()).toEqual([
				[BEN, undefined, 'from Ben'],
				[ANNA, 'Anna', 'from Anna']
			])
			expect(client.placeholderData.size).toBe(0)
		} finally {
			await client.end()
		}
	})

	it('remembers at most 64 requests for one ID', () => {
		const { cache } = makeMapCache()
		const first = addPlaceholderRequest(cache, keyOf('1@lid'))
		for (let user = 2; user <= 64; user++) addPlaceholderRequest(cache, keyOf(`${user}@lid`))
		expect(addPlaceholderRequest(cache, keyOf('1@lid'))).toBe(first)
		addPlaceholderRequest(cache, keyOf('65@lid'))
		expect(addPlaceholderRequest(cache, keyOf('1@lid'))).not.toBe(first)
	})

	it('keeps chats of different kinds apart', () => {
		const { cache } = makeMapCache()
		const keys = ['123@g.us', '123@broadcast'].map(remoteJid => ({ remoteJid, fromMe: true, id: ID }))
		const [first, second] = keys.map(key => addPlaceholderRequest(cache, key))
		expect(second!.cacheKey).not.toBe(first!.cacheKey)
	})

	it('uses no key that is made of the ID and the addresses alone', () => {
		const { cache } = makeMapCache()
		addPlaceholderRequest(cache, keyOf(ANNA))
		const { key, cacheKey } = addPlaceholderRequest(cache, keyOf(BEN))
		const other = { ...key, id: `${key.id}:${key.remoteJid}:${key.participant}` }
		expect(addPlaceholderRequest(cache, other).cacheKey).not.toBe(cacheKey)
	})

	it('leaves the entry of another sender that was saved before a restart', async () => {
		const client = start()
		const { data, cache } = makeMapCache()
		data.set(ID, { key: keyOf(ANNA), pushName: 'Anna' })
		try {
			await client.answer(keyOf(BEN), 'from Ben', { cache })
			expect(data.has(ID)).toBe(true)
			await client.answer(keyOf(ANNA), 'from Anna', { cache })
			expect(data.has(ID)).toBe(false)
			expect(client.received()).toEqual([
				[BEN, undefined, 'from Ben'],
				[ANNA, 'Anna', 'from Anna']
			])
		} finally {
			await client.end()
		}
	})

	it('delivers a message again when you ask for it again', async () => {
		const client = start({ decryptMessage: async () => encodeWAMessage({ conversation: 'arrived' }) })
		try {
			await client.handleMessage(inGroup(encryptedMessage(ID), ANNA))
			const request = client.sock.requestPlaceholderResend(keyOf(ANNA))
			await client.wait(2_500)
			expect(await request).toBeTruthy()
			await client.answer(keyOf(ANNA), 'asked again')
			expect(client.received().map(([, , text]) => text)).toEqual(['arrived', 'asked again'])
		} finally {
			await client.end()
		}
	})
})

describe('placeholder resend guards (#2591)', () => {
	afterEach(() => {
		jest.useRealTimers()
	})

	it.each([{ retryManager: true }, { retryManager: false }])(
		'does not send a second placeholder resend on retry 2 (retryManager=$retryManager)',
		async ({ retryManager }) => {
			jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
			const client = setup({ retryManager })
			try {
				const node = encryptedMessage('msg-once')

				const first = client.sock.sendRetryRequest(node)
				if (!retryManager) {
					await jest.advanceTimersByTimeAsync(2_000)
				}

				await first
				await jest.advanceTimersByTimeAsync(5_500)
				expect(await client.peerMessages()).toHaveLength(1)

				// Simulate the 8-second PDO timeout (or an earlier phone response) clearing placeholderResendCache
				await jest.advanceTimersByTimeAsync(8_500)
				expect(client.placeholderData.has('msg-once')).toBe(false)

				const second = client.sock.sendRetryRequest(node)
				if (!retryManager) {
					await jest.advanceTimersByTimeAsync(2_000)
				}

				await second
				await jest.advanceTimersByTimeAsync(5_500)
				expect(await client.retryReceipts()).toHaveLength(2)
				expect(await client.peerMessages()).toHaveLength(1)
			} finally {
				await client.end()
			}
		}
	)

	it('cancels an in-flight placeholder resend when the message arrives and decrypts during the 2s delay', async () => {
		jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
		let shouldFail = true
		const plaintext = encodeWAMessage({ conversation: 'recovered via sender retry' })
		const client = setup({
			retryManager: true,
			decryptMessage: async () => {
				if (shouldFail) {
					throw new Error('No session found to decrypt message')
				}

				return plaintext
			}
		})
		try {
			const node = encryptedMessage('msg-arrived')

			await client.handleMessage(node)
			// Advance past the 3s schedulePhoneRequest delay into requestPlaceholderResend's 2s delay
			await jest.advanceTimersByTimeAsync(3_500)
			expect(client.placeholderData.has('msg-arrived')).toBe(true)
			expect(await client.peerMessages()).toHaveLength(0)

			// Sender's retry arrives and decrypts cleanly before the 2s delay finishes
			shouldFail = false
			await client.handleMessage(node)
			await jest.advanceTimersByTimeAsync(3_000)

			expect(await client.peerMessages()).toHaveLength(0)
		} finally {
			await client.end()
		}
	})

	it('cancels an unavailable-path placeholder resend when the message arrives during the 2s delay', async () => {
		jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
		const plaintext = encodeWAMessage({ conversation: 'arrived before PDO delay' })
		const client = setup({
			retryManager: true,
			decryptMessage: async () => plaintext
		})
		try {
			const unavailableNode: BinaryNode = {
				tag: 'message',
				attrs: { from: CONTACT, id: 'msg-unavail-arrived', type: 'text', t: String(unixTimestampSeconds()) },
				content: [{ tag: 'unavailable', attrs: {} }]
			}
			await client.handleMessage(unavailableNode)
			await new Promise(resolve => setImmediate(resolve))
			expect(client.placeholderData.has('msg-unavail-arrived')).toBe(true)
			expect(await client.peerMessages()).toHaveLength(0)

			await client.handleMessage(encryptedMessage('msg-unavail-arrived'))
			await jest.advanceTimersByTimeAsync(3_000)

			expect(await client.peerMessages()).toHaveLength(0)
		} finally {
			await client.end()
		}
	})

	it('emits a hosted message as a placeholder without asking the phone for it', async () => {
		jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
		const client = setup()
		const upserted: WAMessage[] = []
		client.sock.ev.on('messages.upsert', ({ messages }) => upserted.push(...messages))
		try {
			await client.handleMessage({
				tag: 'message',
				attrs: { from: CONTACT, id: 'msg-hosted', type: 'text', t: String(unixTimestampSeconds()) },
				content: [{ tag: 'unavailable', attrs: { hosted: 'true' } }]
			})
			await jest.advanceTimersByTimeAsync(6_000)

			expect(await client.peerMessages()).toHaveLength(0)
			expect(upserted).toHaveLength(1)
			expect(upserted[0]!.key.id).toBe('msg-hosted')
			expect(upserted[0]!.messageStubParameters?.[1]).toBe('hosted')
		} finally {
			await client.end()
		}
	})

	it('skips placeholder resend in sendRetryRequest for messages past PLACEHOLDER_MAX_AGE_SECONDS', async () => {
		jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
		const client = setup({ retryManager: true })
		try {
			const oldNode = encryptedMessage('msg-too-old', { ageSeconds: PLACEHOLDER_MAX_AGE_SECONDS + 60 })
			await client.sock.sendRetryRequest(oldNode)
			await jest.advanceTimersByTimeAsync(6_000)

			expect(await client.retryReceipts()).toHaveLength(1)
			expect(await client.peerMessages()).toHaveLength(0)
			expect(client.placeholderData.has('msg-too-old')).toBe(false)
		} finally {
			await client.end()
		}
	})

	it.each<{ label: string; attrs: Record<string, string> }>([
		{ label: 'sender_drop', attrs: { type: 'sender_drop' } },
		{ label: 'bot_unavailable_fanout', attrs: { type: 'bot_unavailable_fanout' } },
		{ label: 'hosted_unavailable_fanout', attrs: { type: 'hosted_unavailable_fanout' } },
		{ label: 'view_once_unavailable_fanout', attrs: { type: 'view_once_unavailable_fanout' } },
		{ label: 'view_once', attrs: { type: 'view_once' } },
		{ label: 'hosted="true"', attrs: { hosted: 'true' } }
	])(
		'skips placeholder resend in sendRetryRequest for excluded unavailable kind ($label)',
		async ({ label, attrs }) => {
			jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
			const client = setup({ retryManager: true })
			try {
				const node = encryptedMessage(`msg-excluded-${label}`, {
					extraContent: [{ tag: 'unavailable', attrs }]
				})
				await client.sock.sendRetryRequest(node)
				await jest.advanceTimersByTimeAsync(6_000)

				expect(await client.retryReceipts()).toHaveLength(1)
				expect(await client.peerMessages()).toHaveLength(0)
				expect(client.placeholderData.has(`msg-excluded-${label}`)).toBe(false)
			} finally {
				await client.end()
			}
		}
	)
	it('does not let a cancelled resend act on a newer request for the same message', async () => {
		jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
		const plaintext = encodeWAMessage({ conversation: 'arrived' })
		const client = setup({ retryManager: true, decryptMessage: async () => plaintext })
		try {
			// request A starts its 2s delay
			await client.handleMessage(unavailableMessage('msg-replaced'))
			await jest.advanceTimersByTimeAsync(500)
			// the message arrives and cancels A
			await client.handleMessage(encryptedMessage('msg-replaced'))
			await jest.advanceTimersByTimeAsync(500)
			// request B starts while A is still in its delay
			await client.handleMessage(unavailableMessage('msg-replaced'))
			expect(client.placeholderData.has('msg-replaced')).toBe(true)

			// A's delay ends: it must neither send nor clear B's marker
			await jest.advanceTimersByTimeAsync(1_100)
			expect(await client.peerMessages()).toHaveLength(0)

			// B's delay ends and B sends once
			await jest.advanceTimersByTimeAsync(1_000)
			expect(await client.peerMessages()).toHaveLength(1)
		} finally {
			await client.end()
		}
	})

	it('delivers a message and cancels its resend while the cache write is still pending', async () => {
		jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
		const plaintext = encodeWAMessage({ conversation: 'arrived during cache write' })
		let releaseWrite: (() => void) | undefined
		const client = setup({
			retryManager: true,
			decryptMessage: async () => plaintext,
			placeholderCacheSet: async write => {
				await new Promise<void>(resolve => {
					releaseWrite = resolve
				})
				await write()
			}
		})
		const upserted: WAMessage[] = []
		client.sock.ev.on('messages.upsert', ({ messages }) => upserted.push(...messages))
		try {
			const unavailable = client.handleMessage(unavailableMessage('msg-slow-write'))
			await new Promise(resolve => setImmediate(resolve))
			expect(releaseWrite).toBeDefined()

			// the message decrypts while the cache write is still pending, and is delivered without waiting for it
			await client.handleMessage(encryptedMessage('msg-slow-write'))
			expect(upserted.map(m => m.message?.conversation)).toContain('arrived during cache write')

			releaseWrite!()
			await unavailable
			await jest.advanceTimersByTimeAsync(3_000)

			expect(await client.peerMessages()).toHaveLength(0)
			expect(client.placeholderData.has('msg-slow-write')).toBe(false)
		} finally {
			await client.end()
		}
	})

	it.each([
		{ label: 'before the request', heldRead: 1 },
		{ label: 'after the 2s delay', heldRead: 2 }
	])('cancels a resend when the message arrives during the cache read $label', async ({ heldRead }) => {
		jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
		const plaintext = encodeWAMessage({ conversation: 'arrived during cache read' })
		let reads = 0
		let releaseRead: (() => void) | undefined
		const client = setup({
			retryManager: true,
			decryptMessage: async () => plaintext,
			placeholderCacheGet: async read => {
				reads += 1
				if (reads === heldRead) {
					await new Promise<void>(resolve => {
						releaseRead = resolve
					})
				}

				return read()
			}
		})
		try {
			const unavailable = client.handleMessage(unavailableMessage('msg-slow-read'))
			await new Promise(resolve => setImmediate(resolve))
			if (heldRead === 2) {
				await jest.advanceTimersByTimeAsync(2_000)
			}

			expect(releaseRead).toBeDefined()

			// the message decrypts while the read is still pending
			await client.handleMessage(encryptedMessage('msg-slow-read'))

			releaseRead!()
			await unavailable
			await jest.advanceTimersByTimeAsync(3_000)

			expect(await client.peerMessages()).toHaveLength(0)
		} finally {
			await client.end()
		}
	})

	it('clears the cache entry of a resend cancelled by closing the socket', async () => {
		jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
		const client = setup({ retryManager: true })
		await client.handleMessage(unavailableMessage('msg-closed'))
		await new Promise(resolve => setImmediate(resolve))
		expect(client.placeholderData.has('msg-closed')).toBe(true)

		await client.end()
		await jest.advanceTimersByTimeAsync(3_000)

		expect(client.placeholderData.has('msg-closed')).toBe(false)
		expect(await client.peerMessages()).toHaveLength(0)
	})

	it('does not let a closed socket clear the resend entry of a socket that shares its cache', async () => {
		jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
		// one cache object passed to both sockets, whose first write is slow
		const shared = makeMapCache()
		const set = shared.cache.set
		let releaseFirstWrite: (() => void) | undefined
		shared.cache.set = async (key, value) => {
			if (!releaseFirstWrite) {
				await new Promise<void>(resolve => {
					releaseFirstWrite = resolve
				})
			}

			await set(key, value)
		}

		const first = setup({ retryManager: true, sharedPlaceholderCache: shared })
		// the first socket's cache write is still pending when it closes
		const firstRequest = first.handleMessage(unavailableMessage('msg-shared'))
		await new Promise(resolve => setImmediate(resolve))
		await first.end()

		// a replacement asks for the same message on the same cache, then the old write finishes
		const second = setup({ retryManager: true, sharedPlaceholderCache: shared })
		try {
			const secondRequest = second.handleMessage(unavailableMessage('msg-shared'))
			await new Promise(resolve => setImmediate(resolve))
			releaseFirstWrite!()
			await Promise.all([firstRequest, secondRequest])
			for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve))
			expect(shared.data.has('msg-shared')).toBe(true)

			await jest.advanceTimersByTimeAsync(2_500)
			expect(await second.peerMessages()).toHaveLength(1)
		} finally {
			await second.end()
		}
	})

	it.each([true, false])(
		'keeps a replacement cache entry during an overlapping read (old timer armed: %s)',
		async armed => {
			jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
			const shared = makeMapCache()
			const first = setup({ sharedPlaceholderCache: shared })
			const second = setup({ sharedPlaceholderCache: shared })
			const key = { remoteJid: CONTACT, id: 'overlap', fromMe: false }
			try {
				if (armed) {
					const original = first.sock.requestPlaceholderResend(key)
					await jest.advanceTimersByTimeAsync(2100)
					expect(await original).toBeTruthy()
					shared.data.delete(key.id)
				}

				let release!: () => void
				const gate = new Promise<void>(resolve => (release = resolve))
				const get = shared.cache.get
				shared.cache.get = async <T>(id: string) => {
					await gate
					return (await get<T>(id)) as T
				}

				const replacement = second.sock.requestPlaceholderResend(key)
				if (!armed) void first.sock.requestPlaceholderResend(key)
				await new Promise(resolve => setImmediate(resolve))
				await first.end()
				release()
				await jest.advanceTimersByTimeAsync(2100)
				expect(await replacement).toBeTruthy()
				expect(await second.peerMessages()).toHaveLength(1)
			} finally {
				await first.end()
				await second.end()
			}
		}
	)

	it('does not let a queued duplicate reserve the shared cache after its socket ends', async () => {
		jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
		const shared = makeMapCache()
		const first = setup({ sharedPlaceholderCache: shared })
		const second = setup({ sharedPlaceholderCache: shared })
		const key = { remoteJid: CONTACT, id: 'queued', fromMe: false }
		let release!: () => void
		const gate = new Promise<void>(resolve => (release = resolve))
		const get = shared.cache.get
		shared.cache.get = async <T>(id: string) => {
			await gate
			return (await get<T>(id)) as T
		}

		try {
			const old = Promise.allSettled([
				first.sock.requestPlaceholderResend(key),
				first.sock.requestPlaceholderResend(key)
			])
			await new Promise(resolve => setImmediate(resolve))
			await first.end()
			const replacement = second.sock.requestPlaceholderResend(key)
			release()
			await jest.advanceTimersByTimeAsync(2100)
			await old
			expect(await replacement).toBeTruthy()
			expect(await second.peerMessages()).toHaveLength(1)
		} finally {
			release()
			await first.end()
			await second.end()
		}
	})

	it.each(['throw', 'reject', 'late 428'])('retries a failed cache delete after a 428 (%s)', async failure => {
		jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
		const shared = makeMapCache()
		let deletes = 0
		shared.cache.del = id => {
			if (++deletes === 1) {
				const error = new Error('cache unavailable')
				if (failure === 'throw') throw error
				return Promise.reject(error)
			}

			shared.data.delete(id)
		}

		const first = setup({ sharedPlaceholderCache: shared })
		const second = setup({ sharedPlaceholderCache: shared })
		const key = { remoteJid: CONTACT, id: 'failed-send', fromMe: false }
		const closed = new Boom('Connection Closed', { statusCode: 428 })
		first.sock.ws.send = (_data, cb) => {
			if (failure === 'late 428') setTimeout(() => cb?.(closed), 8500)
			else cb?.(closed)
			return false
		}

		try {
			const failed = expect(first.sock.requestPlaceholderResend(key)).rejects.toBe(closed)
			await jest.advanceTimersByTimeAsync(failure === 'late 428' ? 10_600 : 2100)
			await failed
			await first.end()
			await new Promise(resolve => setImmediate(resolve))
			expect(deletes).toBe(2)
			expect(shared.data.has(key.id)).toBe(false)

			const replacement = second.sock.requestPlaceholderResend(key)
			await jest.advanceTimersByTimeAsync(8100)
			expect(await replacement).toBeTruthy()
			expect(shared.data.has(key.id)).toBe(true)
			expect(deletes).toBe(2)
		} finally {
			await first.end()
			await second.end()
		}
	})

	it('clears the armed timer and cache when the message decrypts after the phone request', async () => {
		jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
		const plaintext = encodeWAMessage({ conversation: 'recovered from sender' })
		const client = setup({ decryptMessage: async () => plaintext })
		const key = { remoteJid: CONTACT, id: 'late-decrypt', fromMe: false }
		try {
			const request = client.sock.requestPlaceholderResend(key)
			await jest.advanceTimersByTimeAsync(2100)
			expect(await request).toBeTruthy()
			expect(client.placeholderData.has(key.id)).toBe(true)
			await client.handleMessage(encryptedMessage(key.id))
			await new Promise(resolve => setImmediate(resolve))
			expect(client.placeholderData.has(key.id)).toBe(false)
		} finally {
			await client.end()
		}
	})

	it('still delivers a decrypted message when clearing its resend cache entry fails', async () => {
		jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
		const plaintext = encodeWAMessage({ conversation: 'arrived despite cache error' })
		const client = setup({ retryManager: true, decryptMessage: async () => plaintext, failPlaceholderCacheDel: true })
		const upserted: WAMessage[] = []
		client.sock.ev.on('messages.upsert', ({ messages }) => upserted.push(...messages))
		try {
			await client.handleMessage(unavailableMessage('msg-cache-error'))
			await client.handleMessage(encryptedMessage('msg-cache-error'))
			await jest.advanceTimersByTimeAsync(3_000)

			expect(upserted.map(m => m.message?.conversation)).toContain('arrived despite cache error')
			expect(await client.peerMessages()).toHaveLength(0)
		} finally {
			await client.end()
		}
	})

	it('asks the phone once when two first retries race on an async retry counter cache', async () => {
		jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
		const counts = new Map<string, unknown>()
		const tick = () => new Promise(resolve => setImmediate(resolve))
		const msgRetryCounterCache: CacheStore = {
			get: async <T>(key: string) => {
				await tick()
				await tick()
				return counts.get(key) as T
			},
			set: async (key, value) => {
				counts.set(key, value)
			},
			del: async key => {
				counts.delete(key)
			},
			flushAll: async () => counts.clear()
		}
		const client = setup({ retryManager: false, msgRetryCounterCache })
		try {
			const node = encryptedMessage('msg-race')
			const both = Promise.all([client.sock.sendRetryRequest(node), client.sock.sendRetryRequest(node)])
			// the cache answers on later event-loop turns, so let it settle between timer steps
			for (let step = 0; step < 20; step++) {
				await tick()
				await jest.advanceTimersByTimeAsync(250)
			}

			await both

			expect(await client.retryReceipts()).toHaveLength(2)
			expect(await client.peerMessages()).toHaveLength(1)
		} finally {
			await client.end()
		}
	})

	it('skips automatic placeholder resend on failed decrypt and plain unavailable when enableAutoPlaceholderResend is false, while manual requestPlaceholderResend still works', async () => {
		jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
		const client = setup({ retryManager: true, enableAutoPlaceholderResend: false })
		const upserted: WAMessage[] = []
		client.sock.ev.on('messages.upsert', ({ messages }) => upserted.push(...messages))
		try {
			await client.sock.sendRetryRequest(encryptedMessage('msg-no-auto-decrypt'))
			await client.handleMessage(unavailableMessage('msg-no-auto-unavail'))
			await jest.advanceTimersByTimeAsync(6_000)

			expect(await client.retryReceipts()).toHaveLength(1)
			expect(upserted.some(m => m.key.id === 'msg-no-auto-unavail')).toBe(true)
			expect(await client.peerMessages()).toHaveLength(0)

			// Manual on-demand resend still works
			const req = client.sock.requestPlaceholderResend({
				remoteJid: CONTACT,
				fromMe: false,
				id: 'msg-manual'
			})
			await jest.advanceTimersByTimeAsync(2_500)
			await req
			expect(await client.peerMessages()).toHaveLength(1)
		} finally {
			await client.end()
		}
	})

	it('respects serverProps.placeholderMessageResendMaxDays (AB prop 3639)', async () => {
		jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
		const client = setup({ retryManager: true })
		try {
			client.sock.serverProps.placeholderMessageResendMaxDays = 2
			const threeDaysOld = encryptedMessage('msg-3d-old', { ageSeconds: 3 * 24 * 60 * 60 })
			await client.sock.sendRetryRequest(threeDaysOld)
			await jest.advanceTimersByTimeAsync(6_000)

			expect(await client.retryReceipts()).toHaveLength(1)
			expect(await client.peerMessages()).toHaveLength(0)
		} finally {
			await client.end()
		}
	})

	it('still emits the stub of a message that is only too old for the server limit', async () => {
		jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
		const client = setup({ retryManager: true })
		try {
			client.sock.serverProps.placeholderMessageResendMaxDays = 2
			const ids: (string | null | undefined)[] = []
			client.sock.ev.on('messages.upsert', ({ messages }) => ids.push(...messages.map(({ key }) => key.id)))
			await client.handleMessage(unavailableMessage('msg-stub-3d', 3 * 24 * 60 * 60))
			client.sock.ev.flush()
			await jest.advanceTimersByTimeAsync(6_000)

			expect(ids).toEqual(['msg-stub-3d'])
			expect(await client.peerMessages()).toHaveLength(0)
		} finally {
			await client.end()
		}
	})

	it('does not send a second automatic placeholder resend for the same message id after the 8s cache expiry', async () => {
		jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
		const client = setup({ retryManager: true })
		try {
			await client.handleMessage(unavailableMessage('msg-redelivered'))
			await jest.advanceTimersByTimeAsync(2_500)
			expect(await client.peerMessages()).toHaveLength(1)

			// Let the 8s PDO timeout clear placeholderResendCache
			await jest.advanceTimersByTimeAsync(8_500)
			expect(client.placeholderData.has('msg-redelivered')).toBe(false)

			// Redelivered unavailable stanza in the same session should not wake the phone again
			await client.handleMessage(unavailableMessage('msg-redelivered'))
			await jest.advanceTimersByTimeAsync(2_500)
			expect(await client.peerMessages()).toHaveLength(1)
		} finally {
			await client.end()
		}
	})

	it('skips a scheduled resend when the message was already requested while it waited', async () => {
		jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
		const client = setup({ retryManager: true })
		try {
			await client.handleMessage(unavailableMessage('msg-scheduled'))
			await jest.advanceTimersByTimeAsync(1_000)
			// scheduled 3s from now, before the first request is sent
			await client.sock.sendRetryRequest(encryptedMessage('msg-scheduled'))
			await jest.advanceTimersByTimeAsync(1_500)
			expect(await client.peerMessages()).toHaveLength(1)

			// the phone's answer clears the entry
			client.placeholderData.delete('msg-scheduled')
			await jest.advanceTimersByTimeAsync(6_000)
			expect(await client.peerMessages()).toHaveLength(1)
		} finally {
			await client.end()
		}
	})
})

describe('messages of two senders with the same ID', () => {
	const GROUP = '120363000000000001@g.us'
	const ANNA = '200000000000011:1@lid'
	const ANNA_PN = '15550000011:1@s.whatsapp.net'
	const BEN = '200000000000012:1@lid'
	const CARA = '200000000000013:1@lid'

	const groupMessage = (id: string, participant: string, attrs: Record<string, string> = {}): BinaryNode => ({
		...encryptedMessage(id),
		attrs: { ...encryptedMessage(id).attrs, from: GROUP, participant, ...attrs }
	})

	beforeEach(() => {
		jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
	})
	afterEach(() => {
		jest.useRealTimers()
	})

	const askedCounts = async (client: ReturnType<typeof setup>) =>
		(await client.retryReceipts()).map(({ attrs, content }) => [
			attrs.participant,
			(content as BinaryNode[])[0]!.attrs.count
		])

	it('have their own retry count and limit', async () => {
		const { data, cache } = makeMapCache()
		const client = setup({ msgRetryCounterCache: cache, enableAutoPlaceholderResend: false })
		try {
			await client.sock.sendRetryRequest(groupMessage('same-id', ANNA))
			await client.sock.sendRetryRequest(groupMessage('same-id', BEN))
			for (let i = 0; i < 6; i++) await client.sock.sendRetryRequest(groupMessage('same-id', ANNA))
			await client.sock.sendRetryRequest(groupMessage('same-id', CARA))

			expect(await askedCounts(client)).toEqual([
				[ANNA, '1'],
				[BEN, '1'],
				[ANNA, '2'],
				[ANNA, '3'],
				[ANNA, '4'],
				[ANNA, '5'],
				[CARA, '1']
			])
			expect([...data]).toEqual([
				[`same-id:${ANNA}`, 5],
				[`same-id:${BEN}`, 1],
				[`same-id:${CARA}`, 1]
			])
		} finally {
			await client.end()
		}
	})

	it('keeps to a limit that the retry cache already has', async () => {
		const { data, cache } = makeMapCache()
		data.set(`same-id:${ANNA}`, 5)
		const client = setup({ msgRetryCounterCache: cache, enableAutoPlaceholderResend: false })
		try {
			await client.sock.sendRetryRequest(groupMessage('same-id', ANNA))
			await client.sock.sendRetryRequest(groupMessage('same-id', BEN))
			expect(await askedCounts(client)).toEqual([[BEN, '1']])
		} finally {
			await client.end()
		}
	})

	it('keeps a message we sent when one we received reaches its limit', async () => {
		const client = setup({ enableAutoPlaceholderResend: false })
		const manager = client.sock.messageRetryManager!
		try {
			manager.addRecentMessage(GROUP, 'same-id', { conversation: 'sent by us' })
			for (let i = 0; i < 6; i++) await client.sock.sendRetryRequest(groupMessage('same-id', ANNA))
			expect(await client.retryReceipts()).toHaveLength(5)
			expect(manager.getRecentMessage(GROUP, 'same-id')?.message).toEqual({ conversation: 'sent by us' })
		} finally {
			await client.end()
		}
	})

	const directMessage = (from: string, attrs: Record<string, string> = {}): BinaryNode => {
		const node = encryptedMessage('same-id')
		return { ...node, attrs: { ...node.attrs, from, ...attrs } }
	}

	// a stanza gives the other address of its sender without the device
	it.each([
		['still asks', 'another sender', groupMessage('same-id', ANNA), groupMessage('same-id', BEN), 1],
		['does not ask', 'the same address', groupMessage('same-id', ANNA), groupMessage('same-id', ANNA), 0],
		[
			'does not ask',
			'the phone number of a LID',
			groupMessage('same-id', ANNA),
			groupMessage('same-id', ANNA_PN, { participant_lid: jidNormalizedUser(ANNA) }),
			0
		],
		[
			'does not ask',
			'the LID of a phone number',
			groupMessage('same-id', ANNA_PN),
			groupMessage('same-id', ANNA, { participant_pn: jidNormalizedUser(ANNA_PN) }),
			0
		],
		[
			'does not ask',
			'the phone number of a LID in a direct chat',
			directMessage(ANNA),
			directMessage(ANNA_PN, { sender_lid: jidNormalizedUser(ANNA) }),
			0
		]
	])('%s the phone when a readable copy arrives from %s', async (_, __, unreadable, copy, asked) => {
		const client = setup({ decryptMessage: async () => encodeWAMessage({ conversation: 'arrived' }) })
		try {
			await client.sock.sendRetryRequest(unreadable)
			await client.handleMessage(copy)
			await jest.advanceTimersByTimeAsync(6_000)
			expect(await client.peerMessages()).toHaveLength(asked)
		} finally {
			await client.end()
		}
	})
})
