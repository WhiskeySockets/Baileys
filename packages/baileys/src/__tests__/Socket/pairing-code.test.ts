import { jest } from '@jest/globals'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { BinaryNode } from '../../WABinary'
import { decodeBinaryNode } from '../../WABinary'

/** the reply the fake server sends to a companion_hello IQ, built from the request */
let reply: ((request: BinaryNode) => BinaryNode | undefined) | undefined
let deliver: ((frames: BinaryNode[]) => void) | undefined

/** In-memory socket client: never connects, answers IQs through `reply` */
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
		if (typeof data !== 'string' && reply) {
			void decodeBinaryNode(Buffer.from(data))
				.then(request => {
					const response = reply?.(request)
					if (response) {
						setImmediate(() => deliver?.([response]))
					}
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
			const frames = nextFrames
			nextFrames = []
			for (const frame of frames) {
				onFrame(frame)
			}
		}
	})
}))

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeSocket } = await import('../../Socket/socket')
const { makeSession } = await import('../TestUtils/session')

const isCompanionHello = (node: BinaryNode) =>
	node.tag === 'iq' &&
	Array.isArray(node.content) &&
	node.content[0]?.tag === 'link_code_companion_reg' &&
	node.content[0].attrs.stage === 'companion_hello'

const setup = async () => {
	const { state, clear } = await makeSession()
	const sock = makeSocket({ ...DEFAULT_CONNECTION_CONFIG, auth: state, defaultQueryTimeoutMs: 2_000 })
	const ws = sock.ws as unknown as FakeSocketClient
	deliver = frames => {
		nextFrames = frames
		ws.emit('message', Buffer.alloc(0))
	}

	return {
		sock,
		teardown: async () => {
			reply = undefined
			deliver = undefined
			await sock.end(undefined)
			await clear()
		}
	}
}

describe('requestPairingCode', () => {
	it('rejects when WhatsApp refuses the companion_hello', async () => {
		reply = request =>
			isCompanionHello(request)
				? {
						tag: 'iq',
						attrs: { id: request.attrs.id!, type: 'error', from: 's.whatsapp.net' },
						content: [{ tag: 'error', attrs: { code: '400', text: 'bad-request' } }]
					}
				: undefined
		const { sock, teardown } = await setup()
		try {
			const updates: unknown[] = []
			sock.ev.on('creds.update', update => updates.push({ me: update.me, pairingCode: update.pairingCode }))
			await expect(sock.requestPairingCode('15550000001')).rejects.toMatchObject({
				message: 'bad-request',
				data: 400
			})
			// the provisional registration is undone, so the next connection registers instead of logging in
			expect(sock.authState.creds.me).toBeUndefined()
			expect(sock.authState.creds.pairingCode).toBeUndefined()
			expect(updates.at(-1)).toEqual({ me: undefined, pairingCode: undefined })
		} finally {
			await teardown()
		}
	})

	it('resolves with the code when WhatsApp accepts the companion_hello', async () => {
		reply = request =>
			isCompanionHello(request)
				? {
						tag: 'iq',
						attrs: { id: request.attrs.id!, type: 'result', from: 's.whatsapp.net' },
						content: [
							{
								tag: 'link_code_companion_reg',
								attrs: { stage: 'companion_hello' },
								content: [{ tag: 'link_code_pairing_ref', attrs: {}, content: Buffer.from('ref') }]
							}
						]
					}
				: undefined
		const { sock, teardown } = await setup()
		try {
			await expect(sock.requestPairingCode('15550000001', 'ABCD1234')).resolves.toBe('ABCD1234')
			expect(sock.authState.creds.me?.id).toBe('15550000001@s.whatsapp.net')
			expect(sock.authState.creds.pairingCode).toBe('ABCD1234')
		} finally {
			await teardown()
		}
	})
})
