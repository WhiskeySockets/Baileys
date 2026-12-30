import { jest } from '@jest/globals'
import P from 'pino'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { SignalRepositoryWithLIDStore } from '../../Types'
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

const { DEFAULT_CONNECTION_CONFIG, KEY_BUNDLE_TYPE } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { initAuthCreds } = await import('../../Utils/auth-utils')
const { encodeBigEndian } = await import('../../Utils/generics')
const { isSessionUnusable } = await import('../../Utils/unusable-session')
const { decodeBinaryNode, S_WHATSAPP_NET } = await import('../../WABinary')

const ME_PN = '5511999999999:4@s.whatsapp.net'
const ME_LID = '123456789012345:4@lid'
const PEER_PN_DEVICE = '5511888888888:3@s.whatsapp.net'
const PEER_LID_DEVICE = '222222222222222:3@lid'
const SENT_AT = '1700000000'
const BASE_KEY = new Uint8Array(32).fill(0xab)

const decodeSentFrame = async (frame: Uint8Array): Promise<BinaryNode> => {
	for (const introSize of [0, 4]) {
		const length = (frame[introSize]! << 16) | (frame[introSize + 1]! << 8) | frame[introSize + 2]!
		if (length === frame.length - introSize - 3) {
			return decodeBinaryNode(Buffer.from(frame.subarray(introSize + 3)))
		}
	}

	throw new Error('unrecognised frame')
}

const keyBundle = (regId: number): BinaryNode[] => [
	{ tag: 'registration', attrs: {}, content: encodeBigEndian(regId) },
	{
		tag: 'keys',
		attrs: {},
		content: [
			{ tag: 'type', attrs: {}, content: KEY_BUNDLE_TYPE },
			{ tag: 'identity', attrs: {}, content: new Uint8Array(32).fill(1) },
			{
				tag: 'key',
				attrs: {},
				content: [
					{ tag: 'id', attrs: {}, content: encodeBigEndian(7, 3) },
					{ tag: 'value', attrs: {}, content: new Uint8Array(32).fill(2) }
				]
			},
			{
				tag: 'skey',
				attrs: {},
				content: [
					{ tag: 'id', attrs: {}, content: encodeBigEndian(1, 3) },
					{ tag: 'value', attrs: {}, content: new Uint8Array(32).fill(3) },
					{ tag: 'signature', attrs: {}, content: new Uint8Array(64).fill(4) }
				]
			}
		]
	}
]

/** as in the answer to a key query, where the keys are not in a node of their own */
const flatKeyBundle = (regId: number): BinaryNode[] => {
	const [registration, keys] = keyBundle(regId)
	return [registration!, ...(keys!.content as BinaryNode[])]
}

const retryReceipt = ({
	id,
	count,
	from = PEER_LID_DEVICE,
	offline,
	bundleRegId,
	retry
}: {
	id: string
	count: number
	from?: string
	offline?: string
	bundleRegId?: number
	retry?: Record<string, string>
}): BinaryNode => ({
	tag: 'receipt',
	attrs: {
		from,
		id,
		type: 'retry',
		t: SENT_AT,
		...(offline !== undefined ? { offline } : {})
	},
	content: [
		{ tag: 'retry', attrs: { count: String(count), id, t: SENT_AT, v: '1', ...retry } },
		...(bundleRegId !== undefined ? keyBundle(bundleRegId) : [])
	]
})

const setup = async ({
	sessionInfo = { baseKey: BASE_KEY, registrationId: 1000 },
	enableRecentMessageCache = true,
	enableAutoSessionRecreation = false,
	learnsLidOnLookup = false,
	keyAnswer = 'none'
}: {
	sessionInfo?: { baseKey: Uint8Array; registrationId: number } | null
	enableRecentMessageCache?: boolean
	enableAutoSessionRecreation?: boolean
	/** the LID is unknown until the session is looked up, like when that asks the server */
	learnsLidOnLookup?: boolean
	/** what WhatsApp answers when it is asked for the keys of a device */
	keyAnswer?: 'keys' | 'none' | 'error'
} = {}) => {
	const creds = initAuthCreds()
	creds.me = { id: ME_PN, lid: ME_LID, name: 'Me' }
	let currentSession = sessionInfo
	const injectE2ESession = jest.fn<SignalRepositoryWithLIDStore['injectE2ESession']>(async () => {
		currentSession = { baseKey: new Uint8Array(32).fill(0xcd), registrationId: 1000 }
	})
	const deleteSession = jest.fn(async () => {
		currentSession = null
	})

	const rows = new Map<string, unknown>()
	const storeMapping = () => {
		rows.set('lid-mapping/5511888888888', '222222222222222')
		rows.set('lid-mapping/222222222222222_reverse', '5511888888888')
	}

	if (!learnsLidOnLookup) storeMapping()

	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		logger: P({ level: 'silent' }),
		markOnlineOnConnect: false,
		maxMsgRetryCount: 5,
		enableRecentMessageCache,
		enableAutoSessionRecreation,
		getMessage: async () => ({ conversation: 'hello' }),
		auth: {
			creds,
			keys: {
				get: async (type, ids) =>
					Object.fromEntries(
						ids.filter(id => rows.has(`${type}/${id}`)).map(id => [id, rows.get(`${type}/${id}`)])
					) as never,
				set: async data => {
					for (const [type, entries] of Object.entries(data)) {
						for (const [id, value] of Object.entries(entries)) {
							if (value === null || value === undefined) rows.delete(`${type}/${id}`)
							else rows.set(`${type}/${id}`, value)
						}
					}
				}
			}
		},
		makeSignalRepository: (auth, logger, pnFromLIDUSync) => ({
			...DEFAULT_CONNECTION_CONFIG.makeSignalRepository(auth, logger, pnFromLIDUSync),
			validateSession: async () => ({ exists: currentSession !== null }),
			getSessionInfo: async () => {
				storeMapping()
				return currentSession
			},
			injectE2ESession,
			deleteSession,
			encryptMessage: async () => ({ type: 'msg' as const, ciphertext: new Uint8Array([1, 2, 3]) })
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
			if (node.attrs.xmlns === 'encrypt' && node.attrs.type === 'get' && keyAnswer !== 'none') {
				const [key] = node.content as BinaryNode[]
				const users = (key!.content as BinaryNode[]).map(({ attrs }) => ({
					tag: 'user',
					attrs,
					content: flatKeyBundle(1000)
				}))
				sock.ws.emit(`TAG:${id}`, {
					tag: 'iq',
					attrs: { id, type: keyAnswer === 'keys' ? 'result' : 'error', from: S_WHATSAPP_NET },
					content:
						keyAnswer === 'keys'
							? [{ tag: 'list', attrs: {}, content: users }]
							: [{ tag: 'error', attrs: { code: '503', text: 'service-unavailable' } }]
				})
				continue
			}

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
		receive: async (node: BinaryNode) => {
			await handleReceipt!(node)
			for (let waited = 0; waited < 2000; waited += 5) {
				await pump()
				if (sentNodes.some(sent => sent.tag === 'ack' && sent.attrs.id === node.attrs.id)) {
					break
				}

				await new Promise(resolve => setTimeout(resolve, 5))
			}
		},
		injectE2ESession,
		deleteSession,
		keyFetches: async () => {
			await pump()
			return sentNodes.filter(node => node.tag === 'iq' && node.attrs.xmlns === 'encrypt' && node.attrs.type === 'get')
		},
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

describe('base-key check on repeated retries', () => {
	it('detects a base-key collision when retry #2 arrives as PN and retry #3 arrives as LID', async () => {
		const client = await setup({ enableAutoSessionRecreation: false })
		try {
			await client.receive(retryReceipt({ id: 'MSG_BK_1', count: 2, from: PEER_PN_DEVICE }))
			expect(client.deleteSession).not.toHaveBeenCalled()

			await client.receive(retryReceipt({ id: 'MSG_BK_1', count: 3, from: PEER_LID_DEVICE }))
			expect(client.deleteSession).toHaveBeenCalledWith([PEER_LID_DEVICE], 'default')
		} finally {
			await client.end()
		}
	})

	it('detects it when the LID of the PN is only learned during retry #2', async () => {
		const client = await setup({ learnsLidOnLookup: true })
		try {
			await client.receive(retryReceipt({ id: 'MSG_BK_3', count: 2, from: PEER_PN_DEVICE }))
			await client.receive(retryReceipt({ id: 'MSG_BK_3', count: 3, from: PEER_LID_DEVICE }))
			expect(client.deleteSession).toHaveBeenCalledWith([PEER_LID_DEVICE], 'default')
		} finally {
			await client.end()
		}
	})

	it('still detects a base-key collision when enableRecentMessageCache is false', async () => {
		const client = await setup({ enableRecentMessageCache: false, enableAutoSessionRecreation: false })
		try {
			await client.receive(retryReceipt({ id: 'MSG_BK_2', count: 2 }))
			expect(client.deleteSession).not.toHaveBeenCalled()

			await client.receive(retryReceipt({ id: 'MSG_BK_2', count: 3 }))
			expect(client.deleteSession).toHaveBeenCalledWith([PEER_LID_DEVICE], 'default')
		} finally {
			await client.end()
		}
	})
})

describe('session recreation on outgoing retry (#3556)', () => {
	const first = (retry: Record<string, string> = {}, more: Partial<Parameters<typeof retryReceipt>[0]> = {}) =>
		retryReceipt({ id: 'MSG_FIRST_RETRY', count: 1, retry, ...more })

	it.each<Record<string, string>>([{}, { error: '0' }, { error: '2' }, { error: 'x' }])(
		'resends on the session when a first retry with %j does not say it is unusable',
		async retry => {
			const client = await setup({ enableAutoSessionRecreation: true, keyAnswer: 'keys' })
			try {
				await client.receive(first(retry))
				expect(client.deleteSession).not.toHaveBeenCalled()
				expect(client.injectE2ESession).not.toHaveBeenCalled()
				expect(await client.keyFetches()).toHaveLength(0)
				expect(await client.resent()).toEqual(['MSG_FIRST_RETRY'])
			} finally {
				await client.end()
			}
		}
	)

	it.each<Record<string, string>>([{ error: '1' }, { error: '4' }, { error: '7' }, { error: '8' }, { session: 'new' }])(
		'replaces the session on a first retry with %j, without deleting it',
		async retry => {
			const client = await setup({ enableAutoSessionRecreation: true, keyAnswer: 'keys' })
			try {
				await client.receive(first(retry, { from: PEER_PN_DEVICE }))
				const [fetch, ...others] = await client.keyFetches()
				expect(others).toHaveLength(0)
				const [key] = fetch!.content as BinaryNode[]
				expect((key!.content as BinaryNode[]).map(user => user.attrs)).toEqual([{ jid: PEER_LID_DEVICE }])
				expect(client.injectE2ESession).toHaveBeenCalledTimes(1)
				expect(client.injectE2ESession).toHaveBeenCalledWith(
					expect.objectContaining({ jid: PEER_LID_DEVICE, onlyIfMissing: undefined })
				)
				expect(client.deleteSession).not.toHaveBeenCalled()
				expect(await client.resent()).toEqual(['MSG_FIRST_RETRY'])
			} finally {
				await client.end()
			}
		}
	)

	it.each(['none', 'error'] as const)(
		'resends on the old session when the answer for the keys is %s',
		async keyAnswer => {
			const client = await setup({ enableAutoSessionRecreation: true, keyAnswer })
			try {
				await client.receive(first({ error: '7' }))
				expect(await client.keyFetches()).toHaveLength(1)
				expect(client.injectE2ESession).not.toHaveBeenCalled()
				expect(client.deleteSession).not.toHaveBeenCalled()
				expect(await client.resent()).toEqual(['MSG_FIRST_RETRY'])
			} finally {
				await client.end()
			}
		}
	)

	it('replaces the session of a device only once an hour', async () => {
		const client = await setup({ enableAutoSessionRecreation: true, keyAnswer: 'keys' })
		try {
			await client.receive(first({ error: '7' }))
			await client.receive(first({ error: '7' }, { id: 'MSG_OTHER' }))
			expect(client.injectE2ESession).toHaveBeenCalledTimes(1)
			expect(await client.resent()).toEqual(['MSG_FIRST_RETRY', 'MSG_OTHER'])
		} finally {
			await client.end()
		}
	})

	it('leaves the session alone when enableAutoSessionRecreation is off', async () => {
		const client = await setup({ keyAnswer: 'keys' })
		try {
			await client.receive(first({ error: '7' }))
			expect(await client.keyFetches()).toHaveLength(0)
			expect(await client.resent()).toEqual(['MSG_FIRST_RETRY'])
		} finally {
			await client.end()
		}
	})

	it('still deletes the session on a second retry', async () => {
		const client = await setup({ enableAutoSessionRecreation: true, keyAnswer: 'keys' })
		try {
			await client.receive(retryReceipt({ id: 'MSG_SECOND_RETRY', count: 2 }))
			expect(client.deleteSession).toHaveBeenCalledWith([PEER_LID_DEVICE], 'default')
			expect(await client.resent()).toEqual(['MSG_SECOND_RETRY'])
		} finally {
			await client.end()
		}
	})
})

describe('isSessionUnusable', () => {
	const retry = (attrs: Record<string, string>): BinaryNode => ({ tag: 'retry', attrs })

	it('ignores the error in a group, where it can be about the sender key', () => {
		expect(isSessionUnusable('123@g.us', retry({ error: '1' }))).toBe(false)
		expect(isSessionUnusable('123@g.us', retry({ session: 'new' }))).toBe(true)
	})

	it('ignores retries of a status, which has a session of its own', () => {
		expect(isSessionUnusable('status@broadcast', retry({ error: '7', session: 'new' }))).toBe(false)
	})
})

describe('offline retry receipt key-bundle guard (WAWebProcessRetryKeyBundle)', () => {
	it('does not inject a stale offline key bundle when no local session exists', async () => {
		const client = await setup({ sessionInfo: null })
		try {
			await client.receive(retryReceipt({ id: 'MSG_OFF_1', count: 2, offline: '0', bundleRegId: 4321 }))

			expect(client.injectE2ESession).not.toHaveBeenCalled()
			expect(await client.keyFetches()).not.toHaveLength(0)
		} finally {
			await client.end()
		}
	})

	it('does not inject a stale offline key bundle when registrationId mismatches and deletes the old session', async () => {
		const client = await setup({ sessionInfo: { baseKey: BASE_KEY, registrationId: 1000 } })
		try {
			await client.receive(retryReceipt({ id: 'MSG_OFF_2', count: 2, offline: '0', bundleRegId: 4321 }))

			expect(client.injectE2ESession).not.toHaveBeenCalled()
			expect(client.deleteSession).toHaveBeenCalledWith([PEER_LID_DEVICE])
			expect(await client.keyFetches()).not.toHaveLength(0)
		} finally {
			await client.end()
		}
	})

	it('injects an offline key bundle when the local session has the same registrationId', async () => {
		const client = await setup({ sessionInfo: { baseKey: BASE_KEY, registrationId: 4321 } })
		try {
			await client.receive(retryReceipt({ id: 'MSG_OFF_3', count: 2, offline: '0', bundleRegId: 4321 }))

			expect(client.injectE2ESession).toHaveBeenCalledTimes(1)
			expect(client.deleteSession).not.toHaveBeenCalled()
			expect(await client.keyFetches()).toHaveLength(0)
		} finally {
			await client.end()
		}
	})

	it('still injects a live (non-offline) key bundle when no local session exists', async () => {
		const client = await setup({ sessionInfo: null })
		try {
			await client.receive(retryReceipt({ id: 'MSG_LIVE_1', count: 2, bundleRegId: 4321 }))

			expect(client.injectE2ESession).toHaveBeenCalledTimes(1)
			expect(await client.keyFetches()).toHaveLength(0)
		} finally {
			await client.end()
		}
	})
})
