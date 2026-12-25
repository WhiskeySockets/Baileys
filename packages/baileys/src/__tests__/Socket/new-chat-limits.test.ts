import { jest } from '@jest/globals'
import P from 'pino'
import { AbstractSocketClient } from '../../Socket/Client/types'
import { type BinaryNode, decodeBinaryNode, getBinaryNodeChild, S_WHATSAPP_NET } from '../../WABinary'

let answer: unknown
const queries: BinaryNode[] = []

class FakeSocketClient extends AbstractSocketClient {
	isOpen = true
	isClosed = false
	isClosing = false
	isConnecting = false
	connect() {}
	async close() {
		this.isOpen = false
		this.isClosed = true
		this.emit('close')
	}
	send(data: Uint8Array | string, cb?: (err?: Error) => void) {
		if (typeof data !== 'string') {
			void decodeBinaryNode(Buffer.from(data)).then(node => {
				if (node.attrs.xmlns !== 'w:mex') return
				queries.push(node)
				const reply: BinaryNode = {
					tag: 'iq',
					attrs: { type: 'result', from: S_WHATSAPP_NET, id: node.attrs.id! },
					content: [{ tag: 'result', attrs: {}, content: Buffer.from(JSON.stringify(answer)) }]
				}
				this.emit(`TAG:${node.attrs.id}`, reply)
			})
		}

		cb?.()
		return true
	}
}

jest.unstable_mockModule('../../Utils/noise-handler', () => ({
	verifyNoiseCertificateChain: () => {},
	makeNoiseHandler: () => ({
		encodeFrame: (data: Uint8Array) => data,
		encrypt: (data: Uint8Array) => data,
		processHandshake: () => new Uint8Array(),
		finishInit: async () => {},
		decodeFrame: async () => {}
	})
}))

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeSocket } = await import('../../Socket/socket')
const { makeSession } = await import('../TestUtils/session')

describe('fetchNewChatMessageCap', () => {
	let sock: ReturnType<typeof makeSocket>
	let clear: () => Promise<void>

	beforeEach(async () => {
		queries.length = 0
		const session = await makeSession()
		clear = session.clear
		sock = makeSocket({ ...DEFAULT_CONNECTION_CONFIG, auth: session.state, logger: P({ level: 'silent' }) })
	})

	afterEach(async () => {
		await sock.destroy()
		await clear()
	})

	it('asks for the limit of new chats and returns every field unchanged', async () => {
		const info = {
			total_quota: -1,
			used_quota: -1,
			cycle_start_timestamp: '0',
			cycle_end_timestamp: '0',
			server_sent_timestamp: '1700000000',
			ote_status: 'NOT_ELIGIBLE',
			mv_status: 'NOT_ELIGIBLE',
			capping_status: 'NONE',
			subscription_status: { status: 'ACTIVE', name: 'MP4B' }
		}
		answer = { data: { xwa2_message_capping_info: info } }

		await expect(sock.fetchNewChatMessageCap()).resolves.toEqual(info)

		expect(queries).toHaveLength(1)
		const query = getBinaryNodeChild(queries[0], 'query')!
		// WAWebMexFetchNewChatMessageCappingInfoJob
		expect(query.attrs.query_id).toBe('27910975521856601')
		expect(JSON.parse((query.content as Buffer).toString())).toEqual({
			variables: { input: { type: 'INDIVIDUAL_NEW_CHAT_THREAD' } }
		})
	})

	it('rejects when the server answers with an error', async () => {
		answer = { errors: [{ message: 'nope', extensions: { error_code: 403 } }] }
		await expect(sock.fetchNewChatMessageCap()).rejects.toMatchObject({ output: { statusCode: 403 } })
	})
})
