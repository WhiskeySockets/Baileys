import { jest } from '@jest/globals'
import { proto } from 'protococktail'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { AuthenticationCreds, SocketConfig, WABrowserDescription } from '../../Types'
import type { BinaryNode } from '../../WABinary'
import {
	decodeBinaryNode,
	getBinaryNodeChild,
	getBinaryNodeChildBuffer,
	getBinaryNodeChildString
} from '../../WABinary'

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
		if (typeof data !== 'string' && reply) {
			void decodeBinaryNode(Buffer.from(data))
				.then(request => {
					const response = reply?.(request)
					if (response) {
						setImmediate(() => deliver?.([response]))
					}

					cb?.()
				})
				.catch(error => cb?.(error))
		} else {
			cb?.()
		}

		return true
	}
}

let nextFrames: BinaryNode[] = []
const encrypt = jest.fn((data: Uint8Array) => data)

jest.unstable_mockModule('../../Utils/noise-handler', () => ({
	verifyNoiseCertificateChain: () => {},
	makeNoiseHandler: () => ({
		isFinished: true,
		encodeFrame: (data: Uint8Array) => data,
		encrypt,
		processHandshake: () => new Uint8Array(),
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
const { makeMessagesRecvSocket } = await import('../../Socket/messages-recv')
const { aesEncryptCTR, Curve, derivePairingCodeKey } = await import('../../Utils/crypto')
const { makeSession } = await import('../TestUtils/session')

const isCompanionHello = (node: BinaryNode) =>
	node.tag === 'iq' &&
	Array.isArray(node.content) &&
	node.content[0]?.tag === 'link_code_companion_reg' &&
	node.content[0].attrs.stage === 'companion_hello'

const setup = async (creds: Partial<AuthenticationCreds> = {}, config: Partial<SocketConfig> = {}) => {
	const { state, clear } = await makeSession()
	Object.assign(state.creds, creds)
	encrypt.mockClear()
	const logger = DEFAULT_CONNECTION_CONFIG.logger.child({})
	const sock = makeMessagesRecvSocket({
		...DEFAULT_CONNECTION_CONFIG,
		logger,
		auth: state,
		defaultQueryTimeoutMs: 2_000,
		...config
	})
	deliver = frames => {
		nextFrames = frames
		sock.ws.emit('message', Buffer.alloc(0))
	}

	return {
		sock,
		logger,
		teardown: async () => {
			reply = undefined
			deliver = undefined
			await sock.end(undefined)
			await clear()
		}
	}
}

describe('requestPairingCode', () => {
	it.each([
		{ label: 'requested code', creds: { pairingCode: 'ABCD1234' }, register: true },
		{ label: 'waiting for pair-success', creds: { pairingCode: 'ABCD1234', registered: true }, register: true },
		{ label: 'QR session', creds: {}, register: false },
		{ label: 'signed account', creds: { pairingCode: 'ABCD1234', account: {} }, register: false },
		{
			label: 'saved signal identity',
			creds: {
				pairingCode: 'ABCD1234',
				signalIdentities: [
					{ identifier: { name: '15550000001', deviceId: 1 }, identifierKey: Curve.generateKeyPair().public }
				]
			},
			register: false
		}
	])('chooses the reconnect handshake for $label', async ({ register, creds }) => {
		const id = register ? '15550000001@s.whatsapp.net' : '15550000001:1@s.whatsapp.net'
		const { sock, teardown } = await setup({ ...creds, me: { id, name: 'Test' } })
		try {
			const [open] = sock.ws.listeners('open')
			if (!open) throw new Error('Missing socket open handler')
			const ready = open()
			sock.ws.emit('frame', proto.HandshakeMessage.encode({ serverHello: {} }).finish())
			await ready

			const payload = encrypt.mock.lastCall?.[0]
			if (!payload) throw new Error('Missing handshake payload')
			const client = proto.ClientPayload.decode(payload)
			expect(Boolean(client.devicePairingData)).toBe(register)
			expect(client.passive).toBe(!register)
		} finally {
			await teardown()
		}
	})

	it('acks a reference-only notification and sends companion_finish on primary_hello', async () => {
		const { sock, logger, teardown } = await setup()
		try {
			const [handle] = sock.ws.listeners('CB:notification')
			if (!handle) throw new Error('Missing notification handler')
			const errors = jest.spyOn(logger, 'error')
			const sent: BinaryNode[] = []
			reply = node => {
				sent.push(node)
				if (node.tag === 'iq') {
					return { tag: 'iq', attrs: { id: node.attrs.id!, type: 'result', from: 's.whatsapp.net' } }
				}
			}

			const code = await sock.requestPairingCode('15550000001')
			const hello = getBinaryNodeChild(sent.find(isCompanionHello), 'link_code_companion_reg')
			expect(getBinaryNodeChildBuffer(hello, 'link_code_pairing_nonce')).toEqual(Buffer.from([0]))
			const ref = { tag: 'link_code_pairing_ref', attrs: {}, content: Buffer.from('ref') }
			const notify = (id: string, child: BinaryNode) =>
				handle({
					tag: 'notification',
					attrs: { id, type: 'link_code_companion_reg', from: 's.whatsapp.net' },
					content: [child]
				})

			await notify('ref', { tag: 'link_code_companion_reg', attrs: {}, content: [ref] })
			expect(errors).not.toHaveBeenCalled()
			expect(sent).toContainEqual(
				expect.objectContaining({ tag: 'ack', attrs: expect.objectContaining({ id: 'ref' }) })
			)
			expect(sock.authState.creds.registered).toBe(false)

			const salt = Buffer.alloc(32)
			const iv = Buffer.alloc(16)
			const key = await derivePairingCodeKey(code, salt)
			const encrypted = aesEncryptCTR(Curve.generateKeyPair().public, key, iv)
			await notify('hello', {
				tag: 'link_code_companion_reg',
				attrs: { stage: 'primary_hello' },
				content: [
					ref,
					{ tag: 'primary_identity_pub', attrs: {}, content: Curve.generateKeyPair().public },
					{
						tag: 'link_code_pairing_wrapped_primary_ephemeral_pub',
						attrs: {},
						content: Buffer.concat([salt, iv, encrypted])
					}
				]
			})
			expect(errors).not.toHaveBeenCalled()
			const stages = sent
				.filter(node => node.tag === 'iq')
				.map(node => getBinaryNodeChild(node, 'link_code_companion_reg')?.attrs.stage)
			expect(stages).toEqual(['companion_hello', 'companion_finish'])
		} finally {
			await teardown()
		}
	})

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

	it.each<[WABrowserDescription, string, string]>([
		[['My App', 'Chrome', '1.0.0'], '1', 'Chrome (Mac OS)'],
		[['Ubuntu', 'My App', '22.04.4'], '1', 'Chrome (Ubuntu)'],
		[['Ubuntu', 'constructor', '22.04.4'], '1', 'Chrome (Ubuntu)'],
		[['Windows', 'Firefox', '10.0.22631'], '3', 'Firefox (Windows)'],
		[['Mac OS', 'Desktop', '14.4.1'], '7', 'Desktop (Mac OS)'],
		[['Chrome', 'Android', ''], '9', 'Android (Chrome)']
	])('asks for a code as %j with a platform WhatsApp accepts', async (browser, id, display) => {
		let hello: BinaryNode | undefined
		reply = request => {
			if (!isCompanionHello(request)) return
			hello = getBinaryNodeChild(request, 'link_code_companion_reg')
			return { tag: 'iq', attrs: { id: request.attrs.id!, type: 'result', from: 's.whatsapp.net' } }
		}

		const { sock, teardown } = await setup({}, { browser })
		try {
			await sock.requestPairingCode('15550000001')
			expect(getBinaryNodeChildString(hello, 'companion_platform_id')).toBe(id)
			expect(getBinaryNodeChildString(hello, 'companion_platform_display')).toBe(display)
		} finally {
			await teardown()
		}
	})
})
