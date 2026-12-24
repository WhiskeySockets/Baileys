import { jest } from '@jest/globals'
import P from 'pino'
import type { proto } from 'protococktail'
import { AbstractSocketClient } from '../../Socket/Client/types'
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

const { DEFAULT_CONNECTION_CONFIG, KEY_BUNDLE_TYPE } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { initAuthCreds } = await import('../../Utils/auth-utils')
const { encodeBigEndian } = await import('../../Utils/generics')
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

/** the key bundle a device attaches to a retry receipt so the sender can rebuild the session */
const keyBundle = (): BinaryNode[] => [
	{ tag: 'registration', attrs: {}, content: encodeBigEndian(4321) },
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

/** a retry receipt from CONTACT_DEVICE, with or without its key bundle */
const retryReceipt = (id: string, count: number, withKeys = false): BinaryNode => ({
	tag: 'receipt',
	attrs: { from: CONTACT_DEVICE, id, type: 'retry', t: SENT_AT },
	content: [{ tag: 'retry', attrs: { count: String(count), id, t: SENT_AT, v: '1' } }, ...(withKeys ? keyBundle() : [])]
})

const setup = (getMessage: () => Promise<proto.IMessage | undefined>, hasSession = false) => {
	const creds = initAuthCreds()
	creds.me = { id: ME_PN, lid: ME_LID, name: 'Me' }
	const injectE2ESession = jest.fn(async () => {})
	const deleteSession = jest.fn(async () => {})
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		logger: P({ level: 'silent' }),
		markOnlineOnConnect: false,
		maxMsgRetryCount: 5,
		enableAutoSessionRecreation: true,
		enableRecentMessageCache: true,
		getMessage,
		auth: { creds, keys: { get: async () => ({}), set: async () => {} } },
		makeSignalRepository: (auth, logger, pnFromLIDUSync) => ({
			...DEFAULT_CONNECTION_CONFIG.makeSignalRepository(auth, logger, pnFromLIDUSync),
			validateSession: async () => ({ exists: hasSession }),
			getSessionInfo: async () => null,
			injectE2ESession,
			deleteSession,
			encryptMessage: async () => ({ type: 'msg' as const, ciphertext: new Uint8Array([1, 2, 3]) })
		})
	})
	const ws = sock.ws as unknown as FakeSocketClient

	// answers every iq the socket sends with an empty result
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
		injectE2ESession,
		deleteSession,
		/** prekey fetches (`<iq xmlns="encrypt" type="get">`) sent so far */
		keyFetches: async () => {
			await pump()
			return sentNodes.filter(node => node.tag === 'iq' && node.attrs.xmlns === 'encrypt' && node.attrs.type === 'get')
		},
		/** ids of the messages resent so far */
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

describe('retry receipt for a message we no longer have', () => {
	it.each([1, 2, 3])("does not fetch the requester's prekeys at retry count %i", async count => {
		const client = setup(async () => undefined)
		try {
			await client.receive(retryReceipt('MSG_A', count))

			expect(await client.resent()).toEqual([])
			expect(await client.keyFetches()).toHaveLength(0)
		} finally {
			await client.end()
		}
	})

	it.each([2, 3])('leaves a working session alone at retry count %i', async count => {
		const client = setup(async () => undefined, true)
		try {
			await client.receive(retryReceipt('MSG_A', count))

			expect(client.deleteSession).not.toHaveBeenCalled()
			expect(await client.keyFetches()).toHaveLength(0)
		} finally {
			await client.end()
		}
	})

	it('still builds the session from the key bundle the requester sent', async () => {
		const client = setup(async () => undefined)
		try {
			await client.receive(retryReceipt('MSG_A', 2, true))

			expect(await client.resent()).toEqual([])
			expect(client.injectE2ESession).toHaveBeenCalledTimes(1)
			expect(await client.keyFetches()).toHaveLength(0)
		} finally {
			await client.end()
		}
	})

	it('still fetches keys to resend a message it has, when there is no session', async () => {
		const client = setup(async () => ({ conversation: 'hello' }))
		try {
			await client.receive(retryReceipt('MSG_A', 1))

			expect(await client.resent()).toEqual(['MSG_A'])
			expect(await client.keyFetches()).not.toHaveLength(0)
		} finally {
			await client.end()
		}
	})

	it('still uses the key bundle to resend a message it has', async () => {
		const client = setup(async () => ({ conversation: 'hello' }))
		try {
			await client.receive(retryReceipt('MSG_A', 2, true))

			expect(await client.resent()).toEqual(['MSG_A'])
			expect(client.injectE2ESession).toHaveBeenCalledTimes(1)
		} finally {
			await client.end()
		}
	})
})
