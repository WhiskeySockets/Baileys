import { jest } from '@jest/globals'
import P from 'pino'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { CacheStore, SignalKeyStore } from '../../Types'
import type { BinaryNode } from '../../WABinary'

/** In-memory socket client: never connects, records every frame the socket sends */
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

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { initAuthCreds } = await import('../../Utils/auth-utils')
const { decodeBinaryNode, S_WHATSAPP_NET } = await import('../../WABinary')

const ME_PN = '5511999999999:4@s.whatsapp.net'
const ME_LID = '123456789012345:4@lid'
const CONTACT_DEVICE = '222222222222222:3@lid'
const SENT_AT = '1700000000'

/** The Noise handshake never runs, so a frame is [intro on the first frame][3-byte length][node] */
const decodeSentFrame = async (frame: Uint8Array): Promise<BinaryNode> => {
	for (const introSize of [0, 4]) {
		const length = (frame[introSize]! << 16) | (frame[introSize + 1]! << 8) | frame[introSize + 2]!
		if (length === frame.length - introSize - 3) {
			return decodeBinaryNode(Buffer.from(frame.subarray(introSize + 3)))
		}
	}

	throw new Error('unrecognised frame')
}

/** a retry receipt from CONTACT_DEVICE; ids after the first travel as <item> children of the first child */
const retryReceipt = (id: string, count: number, moreIds: string[] = [], from = CONTACT_DEVICE): BinaryNode => ({
	tag: 'receipt',
	attrs: { from, id, type: 'retry', t: SENT_AT },
	content: [
		...(moreIds.length
			? [{ tag: 'list', attrs: {}, content: moreIds.map(itemId => ({ tag: 'item', attrs: { id: itemId } })) }]
			: []),
		{ tag: 'retry', attrs: { count: String(count), id, t: SENT_AT, v: '1' } }
	]
})

const undecryptable = (id: string, encCount?: number, t = SENT_AT): BinaryNode => ({
	tag: 'message',
	attrs: { from: CONTACT_DEVICE, id, type: 'text', t },
	content: [
		{
			tag: 'enc',
			attrs: { type: 'msg', v: '2', ...(encCount !== undefined ? { count: String(encCount) } : {}) },
			content: new Uint8Array([1])
		}
	]
})

const setup = (
	maxMsgRetryCount: number,
	{
		retryManager = false,
		cache,
		hasSession = true,
		keys = { get: async () => ({}), set: async () => {} }
	}: { retryManager?: boolean; cache?: CacheStore; hasSession?: boolean; keys?: SignalKeyStore } = {}
) => {
	const creds = initAuthCreds()
	creds.me = { id: ME_PN, lid: ME_LID, name: 'Me' }
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		logger: P({ level: 'silent' }),
		markOnlineOnConnect: false,
		maxMsgRetryCount,
		enableRecentMessageCache: retryManager,
		msgRetryCounterCache: cache,
		getMessage: async () => ({ conversation: 'hello' }),
		// retries of group messages are answered only for members
		cachedGroupMetadata: async id => ({
			id,
			owner: undefined,
			subject: 'Test Group',
			participants: [{ id: '222222222222222@lid', phoneNumber: '5522222222222@s.whatsapp.net' }]
		}),
		auth: { creds, keys },
		// a session exists for every device; encryption itself is not under test
		makeSignalRepository: (auth, logger, pnFromLIDUSync) => ({
			...DEFAULT_CONNECTION_CONFIG.makeSignalRepository(auth, logger, pnFromLIDUSync),
			validateSession: async () => ({ exists: hasSession }),
			encryptMessage: async () => ({ type: 'msg' as const, ciphertext: new Uint8Array([1, 2, 3]) })
		})
	})
	const ws = sock.ws as unknown as FakeSocketClient

	// answers every iq the socket sends (the session refresh before a resend) with an empty result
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
		receive: (node: BinaryNode) => handleReceipt!(node),
		/** every stanza with this tag sent so far */
		sent: async (tag: string) => {
			await pump()
			return sentNodes.filter(node => node.tag === tag)
		},
		requestRetry: (id: string, encCount?: number, t?: string) => sock.sendRetryRequest(undecryptable(id, encCount, t)),
		/** retry receipts sent so far */
		retryReceiptNodes: async () => {
			await pump()
			return sentNodes.filter(node => node.tag === 'receipt' && node.attrs.type === 'retry')
		},
		/** retry counts of the retry receipts sent so far */
		requested: async () => {
			await pump()
			return sentNodes
				.filter(node => node.tag === 'receipt' && node.attrs.type === 'retry')
				.map(node => Number((node.content as BinaryNode[])[0]!.attrs.count))
		},
		/** ids of the messages resent so far, one entry per resend */
		resent: async () => {
			await pump()
			return sentNodes.filter(node => node.tag === 'message').map(node => node.attrs.id)
		},
		end: async () => {
			stopped = true
			await responder
			await new Promise(resolve => setTimeout(resolve, 50))
			await sock.end(undefined)
		}
	}
}

describe('retry resend target', () => {
	const PRIMARY = '222222222222222@lid'

	it.each([
		['a companion', CONTACT_DEVICE],
		['a primary phone', PRIMARY]
	])('resends only to the device that asked, %s', async (_, from) => {
		const client = setup(3)
		try {
			await client.receive(retryReceipt('MSG_A', 1, [], from))

			const messages = await client.sent('message')
			expect(messages).toHaveLength(1)
			expect(messages[0]!.attrs.to).toBe(from)
			const content = messages[0]!.content as BinaryNode[]
			expect(content.filter(node => node.tag === 'enc').map(node => node.attrs.count)).toEqual(['1'])
			expect(content.some(node => node.tag === 'participants')).toBe(false)
		} finally {
			await client.end()
		}
	})

	const keyFetches = (iqs: BinaryNode[]) =>
		iqs.filter(node => node.attrs.xmlns === 'encrypt' && (node.content as BinaryNode[])?.[0]?.tag === 'key')

	it('does not fetch keys while it has a session', async () => {
		const client = setup(3)
		try {
			await client.receive(retryReceipt('MSG_A', 1))
			expect(keyFetches(await client.sent('iq'))).toEqual([])
		} finally {
			await client.end()
		}
	})

	it('fetches keys without an identity reason when the session is gone', async () => {
		const client = setup(3, { hasSession: false })
		try {
			await client.receive(retryReceipt('MSG_A', 1))
			const fetches = keyFetches(await client.sent('iq'))
			expect(fetches.length).toBeGreaterThan(0)
			for (const fetch of fetches) {
				const [key] = fetch.content as BinaryNode[]
				expect((key!.content as BinaryNode[]).map(user => user.attrs)).toEqual([{ jid: CONTACT_DEVICE }])
			}
		} finally {
			await client.end()
		}
	})
})

it.each([
	['with', true],
	['without', false]
])('does not resend a message whose retry count cannot be saved, %s the retry manager', async (_, retryManager) => {
	const cache: CacheStore = {
		get: () => undefined,
		set: async () => {
			throw new Error('cache outage')
		},
		del: () => {},
		flushAll: () => {}
	}
	const client = setup(3, { retryManager, cache })
	try {
		for (let i = 0; i < 5; i++) await client.receive(retryReceipt('MSG_A', 1))
		expect(await client.resent()).toEqual([])
	} finally {
		await client.end()
	}
})

describe('group sender key after a retry', () => {
	const GROUP = '120363000000000000@g.us'
	const PN_DEVICE = '5522222222222:3@s.whatsapp.net'
	const OTHERS = { '222222222222222@lid': true, '333333333333333:3@lid': true }

	/** the sender-key-memory of GROUP after the device asks for a retry */
	const memoryAfterRetry = async (memory: Record<string, boolean>, requester: string, mapped = true) => {
		const rows = new Map<string, unknown>([[`sender-key-memory/${GROUP}`, memory]])
		if (mapped) {
			rows.set('lid-mapping/5522222222222', '222222222222222')
			rows.set('lid-mapping/222222222222222_reverse', '5522222222222')
		}

		const keys: SignalKeyStore = {
			get: async (type, ids) =>
				Object.fromEntries(
					ids.filter(id => rows.get(`${type}/${id}`)).map(id => [id, rows.get(`${type}/${id}`)])
				) as never,
			set: async data => {
				for (const [type, entries] of Object.entries(data)) {
					for (const [id, value] of Object.entries(entries)) rows.set(`${type}/${id}`, value)
				}
			}
		}
		const client = setup(3, { keys })
		try {
			const receipt = retryReceipt('MSG_G', 1, [], GROUP)
			receipt.attrs.participant = requester
			await client.receive(receipt)
			expect(await client.resent()).toEqual(['MSG_G'])
			return rows.get(`sender-key-memory/${GROUP}`)
		} finally {
			await client.end()
		}
	}

	it('is forgotten only for the device that asked', async () => {
		expect(await memoryAfterRetry({ ...OTHERS, [CONTACT_DEVICE]: true }, CONTACT_DEVICE)).toEqual({
			...OTHERS,
			[CONTACT_DEVICE]: false
		})
	})

	it('is forgotten when the retry comes in the other addressing', async () => {
		expect(await memoryAfterRetry({ ...OTHERS, [CONTACT_DEVICE]: true }, PN_DEVICE)).toEqual({
			...OTHERS,
			[CONTACT_DEVICE]: false
		})
	})

	it('is kept for a LID that shares its digits with the phone number that asked', async () => {
		const sameDigits = { '5522222222222:3@lid': true }
		expect(await memoryAfterRetry({ ...sameDigits, [CONTACT_DEVICE]: true }, PN_DEVICE)).toEqual({
			...sameDigits,
			[CONTACT_DEVICE]: false
		})
	})

	it('stays as it is when the device was not in it', async () => {
		expect(await memoryAfterRetry(OTHERS, CONTACT_DEVICE)).toEqual(OTHERS)
	})

	it('is forgotten for everyone when the device cannot be matched', async () => {
		const everyone = [...Object.keys(OTHERS), CONTACT_DEVICE]
		expect(await memoryAfterRetry({ ...OTHERS, [CONTACT_DEVICE]: true }, PN_DEVICE, false)).toEqual(
			Object.fromEntries(everyone.map(jid => [jid, false]))
		)
	})
})

describe('retry receipt resend budget', () => {
	it.each([1, 2, 5])('resends exactly maxMsgRetryCount=%i times', async max => {
		const client = setup(max)
		try {
			for (let count = 1; count <= max + 2; count++) {
				await client.receive(retryReceipt('MSG_A', 1))
			}

			expect(await client.resent()).toEqual(Array(max).fill('MSG_A'))
		} finally {
			await client.end()
		}
	})

	it('resends the other ids of a batched receipt when the first one is exhausted', async () => {
		const client = setup(1)
		try {
			await client.receive(retryReceipt('MSG_A', 1))
			await client.receive(retryReceipt('MSG_A', 2, ['MSG_B', 'MSG_C']))

			expect(await client.resent()).toEqual(['MSG_A', 'MSG_B', 'MSG_C'])
		} finally {
			await client.end()
		}
	})

	it.each([5, 6])('refuses wire count %i even with a fresh cache and a larger local budget', async count => {
		const client = setup(10, { hasSession: false })
		try {
			await client.receive(retryReceipt('MSG_HIGH', count))
			expect(await client.resent()).toEqual([])
			const acks = (await client.sent('ack')).filter(node => node.attrs.id === 'MSG_HIGH')
			expect(acks).toHaveLength(1)
			const keyFetches = (await client.sent('iq')).filter(
				node => node.attrs.xmlns === 'encrypt' && (node.content as BinaryNode[])?.[0]?.tag === 'key'
			)
			expect(keyFetches).toEqual([])
		} finally {
			await client.end()
		}
	})

	it('resends with a low limit when the first request we see is not the first one', async () => {
		const client = setup(1)
		try {
			await client.receive(retryReceipt('MSG_LATE', 3))
			expect(await client.resent()).toEqual(['MSG_LATE'])
		} finally {
			await client.end()
		}
	})

	it('uses the count of a batched receipt only for the message it is about', async () => {
		const client = setup(5)
		try {
			await client.receive(retryReceipt('MSG_A', 4, ['MSG_B']))
			await client.receive(retryReceipt('MSG_C', 5, ['MSG_D']))
			const counts = (await client.sent('message')).map(({ attrs, content }) => [
				attrs.id,
				(content as BinaryNode[]).find(node => node.tag === 'enc')?.attrs.count
			])
			expect(counts).toEqual([
				['MSG_A', '4'],
				['MSG_B', '1'],
				['MSG_D', '1']
			])
		} finally {
			await client.end()
		}
	})

	it('ignores a retry receipt missing its <retry> child without charging the budget', async () => {
		const client = setup(1)
		try {
			await client.receive({
				tag: 'receipt',
				attrs: { from: CONTACT_DEVICE, id: 'MSG_NO_RETRY', type: 'retry', t: SENT_AT },
				content: []
			})
			expect(await client.resent()).toEqual([])
			// A subsequent valid retry receipt still has its budget available
			await client.receive(retryReceipt('MSG_NO_RETRY', 1))
			expect(await client.resent()).toEqual(['MSG_NO_RETRY'])
		} finally {
			await client.end()
		}
	})
})

describe.each([{ retryManager: true }, { retryManager: false }])('retry request limit, %j', ({ retryManager }) => {
	it('does not start over when the same message keeps failing', async () => {
		const client = setup(3, { retryManager })
		try {
			for (let i = 0; i < 8; i++) {
				await client.requestRetry('MSG_A')
			}

			expect(await client.requested()).toEqual([1, 2, 3])
		} finally {
			await client.end()
		}
	})

	it('continues from the count in msgRetryCounterCache after a reconnect', async () => {
		const data = new Map<string, unknown>()
		const cache: CacheStore = {
			get: <T>(key: string) => data.get(key) as T | undefined,
			set: (key, value) => void data.set(key, value),
			del: key => void data.delete(key),
			flushAll: () => data.clear()
		}
		const first = setup(3, { retryManager, cache })
		await first.requestRetry('MSG_A')
		await first.requestRetry('MSG_A')
		await first.end()

		const second = setup(3, { retryManager, cache })
		try {
			await second.requestRetry('MSG_A')
			await second.requestRetry('MSG_A')
			expect(await second.requested()).toEqual([3])
		} finally {
			await second.end()
		}
	})

	it('honours a custom msgRetryCounterCache returning maxMsgRetryCount to suppress retries and resends', async () => {
		const suppressAll: CacheStore = {
			get: <T>() => 3 as T,
			set: () => {},
			del: () => {},
			flushAll: () => {}
		}
		const client = setup(3, { retryManager, cache: suppressAll })
		try {
			await client.requestRetry('MSG_SUPPRESS')
			await client.receive(retryReceipt('MSG_SUPPRESS', 1))

			expect(await client.requested()).toEqual([])
			expect(await client.resent()).toEqual([])
		} finally {
			await client.end()
		}
	})

	it('keeps distinct retry counts for concurrent retries of the same message', async () => {
		const data = new Map<string, unknown>()
		const asyncCache: CacheStore = {
			get: async <T>(key: string) => {
				await Promise.resolve()
				return data.get(key) as T
			},
			set: async (key, value) => {
				await Promise.resolve()
				data.set(key, value)
			},
			del: async key => {
				await Promise.resolve()
				data.delete(key)
			},
			flushAll: () => data.clear()
		}
		const client = setup(3, { retryManager, cache: asyncCache })
		try {
			await Promise.all([client.requestRetry('MSG_CONC'), client.requestRetry('MSG_CONC')])
			expect((await client.requested()).sort((a, b) => a - b)).toEqual([1, 2])
		} finally {
			await client.end()
		}
	})

	it('continues from the incoming <enc count> when the retry cache is empty', async () => {
		const client = setup(3, { retryManager })
		try {
			await client.requestRetry('MSG_WIRE', 2)
			await client.requestRetry('MSG_EXHAUSTED', 3)

			expect(await client.requested()).toEqual([3])
			const receipts = await client.retryReceiptNodes()
			expect((receipts[0]!.content as BinaryNode[]).some(node => node.tag === 'keys')).toBe(true)
		} finally {
			await client.end()
		}
	})
})

it('asks the phone for a message once, also when its count continues', async () => {
	const client = setup(5)
	try {
		const now = String(Math.floor(Date.now() / 1000))
		await client.requestRetry('MSG_PHONE', 2, now)
		await client.requestRetry('MSG_PHONE', 3, now)
		expect(await client.requested()).toEqual([3, 4])
		expect((await client.sent('message')).filter(node => node.attrs.category === 'peer')).toHaveLength(1)
	} finally {
		await client.end()
	}
})

it.each([
	['the first copy is already at the limit', [5]],
	['a second copy goes over the limit', [4, 5]]
])(
	'still asks the phone when %s',
	async (_, counts) => {
		for (const retryManager of [false, true]) {
			const client = setup(5, { retryManager })
			try {
				const now = String(Math.floor(Date.now() / 1000))
				for (const count of counts) {
					await client.requestRetry('MSG_LIMIT', count, now)
				}

				const phoneRequests = async () => (await client.sent('message')).filter(node => node.attrs.category === 'peer')
				// the retry manager waits a few seconds before it asks
				const deadline = Date.now() + 10_000
				while (!(await phoneRequests()).length && Date.now() < deadline) {
					await new Promise(resolve => setTimeout(resolve, 50))
				}

				expect(await phoneRequests()).toHaveLength(1)
				expect(await client.requested()).toHaveLength(counts.length - 1)
			} finally {
				await client.end()
			}
		}
	},
	15_000
)

it('uses the incremented retry count even if msgRetryCounterCache misses on re-read', async () => {
	const evictingCache: CacheStore = {
		get: () => undefined,
		set: () => {},
		del: () => {},
		flushAll: () => {}
	}
	const client = setup(3, { retryManager: true, cache: evictingCache })
	try {
		await client.requestRetry('MSG_EVICTED')
		await client.requestRetry('MSG_EVICTED')

		expect(await client.requested()).toEqual([1, 2])
		const receipts = await client.retryReceiptNodes()
		expect((receipts[1]!.content as BinaryNode[]).some(node => node.tag === 'keys')).toBe(true)
	} finally {
		await client.end()
	}
})
