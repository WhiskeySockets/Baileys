import { jest } from '@jest/globals'
import P from 'pino'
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
const retryReceipt = (id: string, count: number, moreIds: string[] = []): BinaryNode => ({
	tag: 'receipt',
	attrs: { from: CONTACT_DEVICE, id, type: 'retry', t: SENT_AT },
	content: [
		...(moreIds.length
			? [{ tag: 'list', attrs: {}, content: moreIds.map(itemId => ({ tag: 'item', attrs: { id: itemId } })) }]
			: []),
		{ tag: 'retry', attrs: { count: String(count), id, t: SENT_AT, v: '1' } }
	]
})

const setup = (maxMsgRetryCount: number) => {
	const creds = initAuthCreds()
	creds.me = { id: ME_PN, lid: ME_LID, name: 'Me' }
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		logger: P({ level: 'silent' }),
		markOnlineOnConnect: false,
		maxMsgRetryCount,
		enableRecentMessageCache: false,
		getMessage: async () => ({ conversation: 'hello' }),
		auth: { creds, keys: { get: async () => ({}), set: async () => {} } },
		// a session exists for every device; encryption itself is not under test
		makeSignalRepository: (auth, logger, pnFromLIDUSync) => ({
			...DEFAULT_CONNECTION_CONFIG.makeSignalRepository(auth, logger, pnFromLIDUSync),
			validateSession: async () => ({ exists: true }),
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

describe('retry receipt resend budget', () => {
	it.each([1, 2, 5])('resends exactly maxMsgRetryCount=%i times', async max => {
		const client = setup(max)
		try {
			for (let count = 1; count <= max + 2; count++) {
				await client.receive(retryReceipt('MSG_A', count))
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
})
