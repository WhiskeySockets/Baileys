import { jest } from '@jest/globals'
import P from 'pino'
import { AbstractSocketClient } from '../../Socket/Client/types'
import {
	type AnyMessageContent,
	type MiscMessageGenerationOptions,
	type WAMessage,
	type WAMessageKey,
	WAMessageStatus
} from '../../Types'

/** In-memory socket client whose connection can get lost without any write failing */
class FakeSocketClient extends AbstractSocketClient {
	open = true
	lost = false
	onSend: (() => void) | undefined
	sendError: Error | undefined
	get isOpen() {
		return this.open
	}
	get isClosed() {
		return !this.open
	}
	get isClosing() {
		return false
	}
	get isConnecting() {
		return false
	}
	override get hasFailed() {
		return this.lost
	}
	connect() {
		this.open = true
	}
	async close() {
		this.open = false
	}
	send(_data: Uint8Array | string, cb?: (err?: Error) => void) {
		this.onSend?.()
		cb?.(this.sendError)
		return true
	}
}

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

// keeps what each socket tracks, so a test can check that nothing is left
const { isSameChat, makeLostSends } = await import('../../Socket/lost-sends')
const trackers: ReturnType<typeof makeLostSends>[] = []
jest.unstable_mockModule('../../Socket/lost-sends', () => ({
	isSameChat,
	makeLostSends: (...args: Parameters<typeof makeLostSends>) => {
		const tracker = makeLostSends(...args)
		trackers.push(tracker)
		return tracker
	}
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { initAuthCreds } = await import('../../Utils/auth-utils')

const CONTACT = '5550001111@s.whatsapp.net'
const CONTACT_LID = '100000000000001@lid'
const GROUP = '120363000000000001@g.us'
const CHANNEL = '120363000000000002@newsletter'
const ME = '5511999999999@s.whatsapp.net'
const ME_LID = '100000000000009@lid'
const LOST = { status: WAMessageStatus.ERROR, messageStubParameters: ['428'] }

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

const setup = async ({ listen = true, reusable = false } = {}) => {
	const creds = initAuthCreds()
	creds.me = { id: '5511999999999:4@s.whatsapp.net', lid: '100000000000009:4@lid', name: 'Me' }
	// a token issued this bucket, so the send does not start a privacy token query nobody answers
	const store = new Map<string, unknown>([
		[`tctoken:${CONTACT_LID}`, { token: Buffer.alloc(0), senderTimestamp: Math.floor(Date.now() / 1000) }]
	])
	const devices = new Map<string, unknown>([
		[CONTACT, [{ user: '5550001111', server: 's.whatsapp.net', device: 0 }]],
		[CONTACT_LID, [{ user: '100000000000001', server: 'lid', device: 0 }]],
		[ME, [{ user: '5511999999999', server: 's.whatsapp.net', device: 0 }]],
		[ME_LID, [{ user: '100000000000009', server: 'lid', device: 0 }]]
	])
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		logger: P({ level: 'silent' }),
		markOnlineOnConnect: false,
		fireInitQueries: false,
		...(reusable ? { autoConnect: false, reconnect: false } : {}),
		auth: {
			creds,
			keys: {
				get: async (type: string, ids: string[]) =>
					Object.fromEntries(ids.filter(id => store.has(`${type}:${id}`)).map(id => [id, store.get(`${type}:${id}`)])),
				set: async (data: Record<string, Record<string, unknown>>) => {
					for (const [type, entries] of Object.entries(data)) {
						for (const [id, value] of Object.entries(entries)) store.set(`${type}:${id}`, value)
					}
				}
			} as never
		},
		cachedGroupMetadata: async id => ({
			id,
			owner: undefined,
			subject: 'Group',
			participants: [{ id: CONTACT, admin: null }]
		}),
		userDevicesCache: {
			get: <T>(key: string) => devices.get(key) as T | undefined,
			set: async (key: string, value: unknown) => void devices.set(key, value),
			del: async (key: string) => void devices.delete(key),
			flushAll: async () => devices.clear()
		},
		// a session exists for every device; encryption itself is not under test
		makeSignalRepository: (auth, logger, pnFromLIDUSync) => ({
			...DEFAULT_CONNECTION_CONFIG.makeSignalRepository(auth, logger, pnFromLIDUSync),
			validateSession: async () => ({ exists: true }),
			encryptMessage: async () => ({ type: 'msg' as const, ciphertext: new Uint8Array([1, 2, 3]) }),
			encryptGroupMessage: async () => ({
				senderKeyDistributionMessage: new Uint8Array([1]),
				ciphertext: new Uint8Array([1, 2, 3])
			})
		})
	})
	const ws = sock.ws as unknown as FakeSocketClient
	await sock.signalRepository.lidMapping.storeLIDPNMappings([
		{ lid: CONTACT_LID, pn: CONTACT },
		{ lid: ME_LID, pn: ME }
	])
	if (reusable) sock.connect().catch(() => {})

	/** what the app sees, in order */
	const seen: unknown[] = []
	if (listen) {
		sock.ev.on('messages.upsert', ({ messages }) => seen.push(...messages.map(({ key }) => `sent ${key.id}`)))
		sock.ev.on('messages.update', updates => seen.push(...updates.map(({ key, update }) => [key.id, update])))
		sock.ev.on('connection.update', ({ connection }) => {
			if (connection === 'close') seen.push('close')
		})
	}

	return {
		sock,
		ws,
		seen,
		tracker: trackers.at(-1)!,
		send: async (jid: string, id: string, { catchingUp = false } = {}) => {
			const message = await sock.sendMessage(jid, { text: 'hi' }, { messageId: id })
			await sleep(20)
			// a new connection holds its events back until the messages that arrived offline are done
			if (!catchingUp) sock.ev.flush()
			return message
		},
		ack: (id: string, attrs = {}) =>
			ws.emit('CB:ack,class:message', { tag: 'ack', attrs: { class: 'message', id, from: CONTACT, ...attrs } }),
		receipt: async (id: string, attrs = {}) => {
			ws.emit('CB:receipt', { tag: 'receipt', attrs: { id, from: CONTACT, t: '1700000000', ...attrs } })
			await sleep(20)
		},
		cut: async () => {
			ws.open = false
			ws.emit('close')
			await sleep(50)
		}
	}
}

describe('a message written to a connection that was already lost', () => {
	it.each([
		['the server ends the connection', false],
		['the app ends the socket', true]
	])('is reported once, after the message and before the close, when %s', async (_name, byApp) => {
		const { sock, ws, seen, send, cut } = await setup()
		ws.lost = true
		const message = await send(CONTACT, 'LOST')
		expect(message?.key.id).toBe('LOST')
		expect(message?.status).toBe(WAMessageStatus.PENDING)
		expect(seen).toEqual(['sent LOST'])

		if (byApp) await sock.end(undefined)
		else await cut()
		expect(seen).toEqual(['sent LOST', ['LOST', LOST], 'close'])
		await sock.end(undefined)
	})

	it('carries the error itself when its event was still held back', async () => {
		const { sock, ws, seen, send, cut } = await setup()
		const upserts: WAMessage[] = []
		sock.ev.on('messages.upsert', ({ messages }) => upserts.push(...messages))
		ws.lost = true
		await send(CONTACT, 'HELD', { catchingUp: true })
		expect(seen).toEqual([])

		await cut()
		expect(seen).toEqual(['sent HELD', 'close'])
		expect(upserts).toEqual([expect.objectContaining(LOST)])
		await sock.end(undefined)
	})

	it('is not reported when the ack comes before the connection ends', async () => {
		const { sock, ws, seen, send, ack, cut } = await setup()
		ws.lost = true
		await expect(send(CONTACT, 'ACKED')).resolves.toBeDefined()
		ack('ACKED')
		await cut()
		expect(seen).toEqual(['sent ACKED', 'close'])
		await sock.end(undefined)
	})

	it('is not reported when the ack comes before the write is done', async () => {
		const { sock, ws, seen, send, ack, cut } = await setup()
		ws.lost = true
		ws.onSend = () => ack('ACKED')
		await expect(send(CONTACT, 'ACKED')).resolves.toBeDefined()
		await cut()
		expect(seen).toEqual(['sent ACKED', 'close'])
		await sock.end(undefined)
	})

	it.each<[string, string, object | undefined, WAMessage['status']]>([
		['a late ack', CONTACT, undefined, WAMessageStatus.SERVER_ACK],
		['a late ack in a group', GROUP, undefined, WAMessageStatus.SERVER_ACK],
		['a late receipt', CONTACT, {}, WAMessageStatus.DELIVERY_ACK],
		['a late receipt in a group', GROUP, { from: GROUP, participant: CONTACT }, WAMessageStatus.DELIVERY_ACK]
	])('is corrected once by %s on the same socket', async (_name, jid, receiptAttrs, status) => {
		const { sock, ws, seen, send, ack, receipt, cut } = await setup({ reusable: true })
		try {
			ws.lost = true
			await expect(send(jid, 'LATE')).resolves.toBeDefined()
			await cut()
			expect(seen).toEqual(['sent LATE', ['LATE', LOST], 'close'])

			seen.length = 0
			if (receiptAttrs) await receipt('LATE', receiptAttrs)
			else ack('LATE', { from: jid })
			expect(seen).toEqual([['LATE', { status }]])

			ack('LATE', { from: jid })
			expect(seen).toHaveLength(1)
		} finally {
			await sock.end(undefined)
		}
	})

	it('needs no listener', async () => {
		const { sock, ws, send, cut } = await setup({ listen: false })
		ws.lost = true
		await expect(send(CONTACT, 'UNHEARD')).resolves.toBeDefined()
		await cut()
		await expect(sock.end(undefined)).resolves.toBeUndefined()
	})
})

describe('an answer to a message', () => {
	const cases: [string, string, AnyMessageContent, MiscMessageGenerationOptions][] = [
		['a scheduled message', CONTACT, { text: 'hi' }, { scheduledTimestamp: Math.floor(Date.now() / 1000) + 3600 }],
		[
			'a channel reaction',
			CHANNEL,
			{ react: { key: { remoteJid: CHANNEL, id: 'POST', server_id: '7' } as WAMessageKey, text: '👍' } },
			{}
		],
		['a channel post', CHANNEL, { text: 'hi' }, {}],
		['a message', CONTACT, { text: 'hi' }, {}],
		['a group message', GROUP, { text: 'hi' }, {}],
		['a poll', CONTACT, { poll: { name: 'a or b', values: ['a', 'b'] } }, {}],
		['an edit', CONTACT, { text: 'hi', edit: { remoteJid: CONTACT, fromMe: true, id: 'OLD' } }, {}],
		['a revoke', CONTACT, { delete: { remoteJid: CONTACT, fromMe: true, id: 'OLD' } }, {}],
		['a channel edit', CHANNEL, { text: 'hi', edit: { remoteJid: CHANNEL, fromMe: true, id: 'OLD' } }, {}]
	]

	it.each(cases)('that arrives before the cut keeps %s from being reported', async (_name, jid, content, options) => {
		const { sock, ws, seen, ack, cut } = await setup()
		ws.onSend = () => {
			ws.lost = true
			ack('OLD', { from: jid, edit: '3' })
			ack('ID', { from: jid })
		}

		const message = await sock.sendMessage(jid, content, { messageId: 'ID', ...options })
		expect(message).toBeDefined()
		await cut()
		expect(seen).not.toContainEqual([expect.anything(), LOST])
		expect(seen).toContain('close')
		await sock.end(undefined)
	})

	it.each(cases)('is not waited for once %s was sent', async (_name, jid, content, options) => {
		const { sock, ws, ack, tracker } = await setup()
		// only these two are answered, as they don't resolve without it
		const isAwaited = !!options.scheduledTimestamp || 'react' in content || jid === CHANNEL
		if (isAwaited) {
			ws.onSend = () => {
				ack('OLD', { from: jid, edit: '3' })
				ack('ID', { from: jid })
			}
		}

		await sock.sendMessage(jid, content, { messageId: 'ID', ...options })
		expect(tracker.openCount).toBe(0)
		await sock.end(undefined)
	})

	it('in another chat does not hide a lost message with the same ID', async () => {
		const { sock, ws, seen, send, ack, cut } = await setup()
		ws.lost = true
		await send(GROUP, 'SAME')
		ack('SAME', { from: CONTACT })
		await cut()
		expect(seen).toEqual(['sent SAME', ['SAME', LOST], 'close'])
		await sock.end(undefined)
	})

	it('in another chat does not correct a reported message with the same ID after a reconnect', async () => {
		const { sock, ws, seen, send, ack, receipt, cut } = await setup({ reusable: true })
		try {
			ws.lost = true
			await send(GROUP, 'SAME')
			await cut()
			ws.lost = false
			sock.connect().catch(() => {})
			await sleep(20)
			seen.length = 0

			ack('SAME', { from: CONTACT })
			await receipt('SAME', { from: CONTACT, type: 'retry' })
			expect(seen).toEqual([])
			ack('SAME', { from: GROUP })
			expect(seen).toEqual([['SAME', { status: WAMessageStatus.SERVER_ACK }]])
		} finally {
			await sock.end(undefined)
		}
	})

	it.each([
		['phone number', 'LID', CONTACT, CONTACT_LID],
		['LID', 'phone number', CONTACT_LID, CONTACT],
		['own phone number', 'own LID', ME, ME_LID],
		['own LID', 'own phone number', ME_LID, ME]
	])('counts for a message sent to the %s when it names the %s', async (_to, _from, jid, from) => {
		const { sock, ws, seen, send, ack, cut } = await setup({ reusable: true })
		try {
			ws.lost = true
			await send(jid, 'EARLY')
			ack('EARLY', { from })
			await send(jid, 'LATE')
			await cut()
			expect(seen).toEqual(['sent EARLY', 'sent LATE', ['LATE', LOST], 'close'])
			seen.length = 0
			ack('LATE', { from })
			expect(seen).toEqual([['LATE', { status: WAMessageStatus.SERVER_ACK }]])
		} finally {
			await sock.end(undefined)
		}
	})
})

it('tells chats apart that share their digits, and knows both of our own addresses', () => {
	const me = { id: '5511999999999:4@s.whatsapp.net', lid: '100000000000009:4@lid' }
	const nothingKnown = { peekOtherUser: () => undefined } as unknown as Parameters<typeof isSameChat>[3]
	const same = (a: string, b: string) => isSameChat(a, b, me, nothingKnown)
	expect(same(ME, ME_LID)).toBe(true)
	expect(same(ME_LID, ME)).toBe(true)
	expect(same(CONTACT, '5550001111:3@hosted')).toBe(true)
	expect(same(CONTACT, '5550001111@lid')).toBe(false)
	expect(same(CONTACT, ME_LID)).toBe(false)
	expect(same(GROUP, CONTACT)).toBe(false)
	expect(same(GROUP, GROUP)).toBe(true)
})

it('corrects the message under its own key when a receipt names the other address', async () => {
	const { sock, ws, send, receipt, cut } = await setup({ reusable: true })
	const updates: unknown[] = []
	sock.ev.on('messages.update', items =>
		updates.push(...items.map(({ key, update }) => [key.remoteJid, update.status]))
	)
	try {
		ws.lost = true
		await send(CONTACT, 'LATE')
		await cut()
		await receipt('LATE', { from: CONTACT_LID })
		expect(updates).toEqual([
			[CONTACT, WAMessageStatus.ERROR],
			[CONTACT_LID, WAMessageStatus.DELIVERY_ACK],
			[CONTACT, WAMessageStatus.DELIVERY_ACK]
		])
	} finally {
		await sock.end(undefined)
	}
})

describe('many lost messages', () => {
	it('are all reported, and the last 200 of them can be corrected', () => {
		const tracker = makeLostSends()
		const same = (a: string, b: string) => a === b
		const lose = (id: string) => tracker.track({ remoteJid: CONTACT, fromMe: true, id }).lost()
		lose('first')
		expect(tracker.takeLost()).toHaveLength(1)

		for (let i = 0; i < 1000; i++) lose(`id-${i}`)
		expect(tracker.takeLost()).toHaveLength(1000)
		expect(tracker.openCount).toBe(0)
		expect(tracker.confirm(CONTACT, 'first', same)).toBeUndefined()
		expect(tracker.confirm(CONTACT, 'id-799', same)).toBeUndefined()
		for (let i = 800; i < 1000; i++) expect(tracker.confirm(CONTACT, `id-${i}`, same)?.id).toBe(`id-${i}`)
		expect(tracker.confirm(CONTACT, 'id-999', same)).toBeUndefined()
	})
})

describe('any other message', () => {
	it('gets no event from its ack, a group receipt or the end of the connection', async () => {
		const { sock, seen, send, ack, receipt, cut } = await setup({ reusable: true })
		try {
			await send(CONTACT, 'DIRECT')
			await send(GROUP, 'GROUP')
			ack('DIRECT')
			await receipt('GROUP', { from: GROUP, participant: CONTACT })
			await cut()
			ack('GROUP', { from: GROUP })
			expect(seen).toEqual(['sent DIRECT', 'sent GROUP', 'close'])
		} finally {
			await sock.end(undefined)
		}
	})

	it('still rejects with the same error when its write fails', async () => {
		const { sock, ws, seen, cut } = await setup()
		const error = new Error('write EPIPE')
		ws.lost = true
		ws.sendError = error
		await expect(sock.sendMessage(CONTACT, { text: 'hi' }, { messageId: 'FAILED' })).rejects.toBe(error)
		await cut()
		expect(seen).toEqual(['close'])
		await sock.end(undefined)
	})
})
