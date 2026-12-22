import { jest } from '@jest/globals'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { AuthenticationCreds, ConnectionState, SocketConfig } from '../../Types'
import type { BinaryNode } from '../../WABinary'
import { decodeBinaryNode, S_WHATSAPP_NET } from '../../WABinary'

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
const { Curve } = await import('../../Utils/crypto')
const { NACK_REASONS } = await import('../../Utils/decode-wa-message')
const { makeSession } = await import('../TestUtils/session')

const settle = (ms = 50) => new Promise(resolve => setTimeout(resolve, ms))

const setup = async (creds: Partial<AuthenticationCreds> = {}, config: Partial<SocketConfig> = {}) => {
	sent.length = 0
	const { state, clear } = await makeSession()
	Object.assign(state.creds, creds)
	const logger = DEFAULT_CONNECTION_CONFIG.logger.child({})
	const warnSpy = jest.spyOn(logger, 'warn')
	const sock = makeMessagesRecvSocket({
		...DEFAULT_CONNECTION_CONFIG,
		logger,
		auth: state,
		markOnlineOnConnect: false,
		...config
	})

	const updates: Partial<ConnectionState>[] = []
	sock.ev.on('connection.update', update => updates.push(update))

	const credsUpdates: Partial<AuthenticationCreds>[] = []
	sock.ev.on('creds.update', update => credsUpdates.push(update))

	const receive = async (node: BinaryNode) => {
		nextFrames = [node]
		sock.ws.emit('message', Buffer.alloc(0))
		await settle()
	}

	return {
		sock,
		creds: state.creds,
		updates,
		credsUpdates,
		warnSpy,
		receive,
		teardown: async () => {
			warnSpy.mockRestore()
			sent.length = 0
			await sock.end(undefined)
			await clear()
		}
	}
}

const makePasskeyNotification = ({
	id = 'passkey-1',
	from = S_WHATSAPP_NET,
	content = [
		{
			tag: 'passkey_request_options',
			attrs: {},
			content: Buffer.from(JSON.stringify({ rpId: 'whatsapp.com', challenge: 'abc' }))
		}
	]
}: {
	id?: string
	from?: string | null
	content?: BinaryNode['content']
} = {}): BinaryNode => ({
	tag: 'notification',
	attrs: {
		id,
		...(from !== null ? { from } : {}),
		type: 'passkey_prologue_request',
		t: '1700000000'
	},
	content
})

describe('passkey_prologue_request notification', () => {
	it.each<{ label: string; creds: Partial<AuthenticationCreds> }>([
		{ label: 'unpaired QR session', creds: {} },
		{
			label: 'pairing-code session after requestPairingCode',
			creds: {
				me: { id: '15550000001@s.whatsapp.net', name: '~' },
				pairingCode: 'ABCD1234',
				registered: false
			}
		},
		{
			label: 'pairing-code session after companion_finish (registered and me already set)',
			creds: {
				me: { id: '15550000001@s.whatsapp.net', name: '~' },
				pairingCode: 'ABCD1234',
				registered: true
			}
		}
	])(
		'emits passkeyRequired once, warns once, and leaves advSecretKey untouched for $label',
		async ({ creds: init }) => {
			const { creds, updates, credsUpdates, warnSpy, receive, teardown } = await setup(init)
			try {
				const originalAdvSecret = creds.advSecretKey

				await receive(makePasskeyNotification({ id: 'pk-1' }))
				await receive(makePasskeyNotification({ id: 'pk-2' }))

				expect(updates.filter(u => u.passkeyRequired)).toEqual([{ passkeyRequired: true }])
				expect(warnSpy).toHaveBeenCalledTimes(1)
				expect(creds.advSecretKey).toBe(originalAdvSecret)
				expect(credsUpdates).toHaveLength(0)

				// No outbound IQs; both notifications are cleanly ACKed without error
				expect(sent.filter(node => node.tag === 'iq')).toHaveLength(0)
				for (const id of ['pk-1', 'pk-2']) {
					const ack = sent.find(node => node.tag === 'ack' && node.attrs.id === id)
					expect(ack).toBeDefined()
					expect(ack?.attrs.class).toBe('notification')
					expect(ack?.attrs.type).toBe('passkey_prologue_request')
					expect(ack?.attrs.error).toBeUndefined()
				}
			} finally {
				await teardown()
			}
		}
	)

	it.each<{ label: string; from?: string; content?: BinaryNode['content'] }>([
		{ label: 'bare domain sender s.whatsapp.net', from: 's.whatsapp.net' },
		{ label: 'no children (passkey_request_options is optional)', content: [] },
		{
			label: '1-byte passkey_request_options',
			content: [{ tag: 'passkey_request_options', attrs: {}, content: Buffer.alloc(1, 0x61) }]
		},
		{
			label: '4096-byte passkey_request_options',
			content: [{ tag: 'passkey_request_options', attrs: {}, content: Buffer.alloc(4096, 0x61) }]
		},
		{
			label: 'valid passkey_request_options and 32-byte dbsc_registration',
			content: [
				{ tag: 'passkey_request_options', attrs: {}, content: Buffer.from('{}') },
				{ tag: 'dbsc_registration', attrs: {}, content: Buffer.alloc(32, 0x42) }
			]
		}
	])('accepts valid stanza with $label', async ({ from, content }) => {
		const { updates, receive, teardown } = await setup()
		try {
			await receive(makePasskeyNotification({ id: 'pk-valid', ...(from ? { from } : {}), content }))
			expect(updates.filter(u => u.passkeyRequired)).toEqual([{ passkeyRequired: true }])
			const ack = sent.find(node => node.tag === 'ack' && node.attrs.id === 'pk-valid')
			expect(ack).toBeDefined()
			expect(ack?.attrs.error).toBeUndefined()
		} finally {
			await teardown()
		}
	})

	it.each<{ label: string; creds: Partial<AuthenticationCreds> }>([
		{
			label: 'already paired with creds.account',
			creds: {
				me: { id: '15550000001:1@s.whatsapp.net', name: 'Test' },
				pairingCode: 'ABCD1234',
				registered: true,
				account: {}
			}
		},
		{
			label: 'already paired with creds.signalIdentities',
			creds: {
				me: { id: '15550000001:1@s.whatsapp.net', name: 'Test' },
				pairingCode: 'ABCD1234',
				signalIdentities: [
					{ identifier: { name: '15550000001', deviceId: 1 }, identifierKey: Curve.generateKeyPair().public }
				]
			}
		},
		{
			label: 'already paired QR session (creds.me without pairingCode)',
			creds: {
				me: { id: '15550000001:1@s.whatsapp.net', name: 'Test' }
			}
		}
	])('ignores notification when $label', async ({ creds: init }) => {
		const { creds, updates, warnSpy, receive, teardown } = await setup(init)
		try {
			const originalAdvSecret = creds.advSecretKey

			await receive(makePasskeyNotification({ id: 'pk-paired' }))

			expect(updates.filter(u => u.passkeyRequired)).toHaveLength(0)
			expect(warnSpy).not.toHaveBeenCalled()
			expect(creds.advSecretKey).toBe(originalAdvSecret)

			const ack = sent.find(node => node.tag === 'ack' && node.attrs.id === 'pk-paired')
			expect(ack).toBeDefined()
			expect(ack?.attrs.error).toBeUndefined()
		} finally {
			await teardown()
		}
	})

	it.each<{ label: string; node: BinaryNode }>([
		{
			label: 'sender is a user JID instead of s.whatsapp.net',
			node: makePasskeyNotification({ id: 'bad-from', from: '15550000001@s.whatsapp.net' })
		},
		{
			label: 'sender is missing',
			node: makePasskeyNotification({ id: 'bad-no-from', from: null })
		},
		{
			label: 'sender is another domain JID',
			node: makePasskeyNotification({ id: 'bad-domain', from: '@g.us' })
		},
		{
			label: 'notification content is raw bytes instead of child elements',
			node: makePasskeyNotification({ id: 'bad-content', content: Buffer.from('raw') })
		},
		{
			label: 'passkey_request_options is empty (0 bytes)',
			node: makePasskeyNotification({
				id: 'bad-empty-opts',
				content: [{ tag: 'passkey_request_options', attrs: {}, content: Buffer.alloc(0) }]
			})
		},
		{
			label: 'passkey_request_options has missing content',
			node: makePasskeyNotification({
				id: 'bad-missing-opts',
				content: [{ tag: 'passkey_request_options', attrs: {} }]
			})
		},
		{
			label: 'passkey_request_options exceeds 4096 bytes',
			node: makePasskeyNotification({
				id: 'bad-large-opts',
				content: [{ tag: 'passkey_request_options', attrs: {}, content: Buffer.alloc(4097, 0x61) }]
			})
		},
		{
			label: 'duplicate passkey_request_options children',
			node: makePasskeyNotification({
				id: 'bad-dup-opts',
				content: [
					{ tag: 'passkey_request_options', attrs: {}, content: Buffer.from('{}') },
					{ tag: 'passkey_request_options', attrs: {}, content: Buffer.from('{}') }
				]
			})
		},
		{
			label: 'dbsc_registration is not 32 bytes',
			node: makePasskeyNotification({
				id: 'bad-dbsc-len',
				content: [{ tag: 'dbsc_registration', attrs: {}, content: Buffer.alloc(31, 0x42) }]
			})
		},
		{
			label: 'duplicate dbsc_registration children',
			node: makePasskeyNotification({
				id: 'bad-dup-dbsc',
				content: [
					{ tag: 'dbsc_registration', attrs: {}, content: Buffer.alloc(32, 0x42) },
					{ tag: 'dbsc_registration', attrs: {}, content: Buffer.alloc(32, 0x42) }
				]
			})
		}
	])('NACKs with ParsingError and does not emit when $label', async ({ node }) => {
		const { creds, updates, receive, teardown } = await setup()
		try {
			const originalAdvSecret = creds.advSecretKey

			await receive(node)

			expect(updates.filter(u => u.passkeyRequired)).toHaveLength(0)
			expect(creds.advSecretKey).toBe(originalAdvSecret)

			const nack = sent.find(n => n.tag === 'ack' && n.attrs.id === node.attrs.id)
			expect(nack).toBeDefined()
			expect(nack?.attrs.error).toBe(NACK_REASONS.ParsingError.toString())

			// A valid notification later on the same connection still fires
			await receive(makePasskeyNotification({ id: 'pk-after-invalid' }))
			expect(updates.filter(u => u.passkeyRequired)).toEqual([{ passkeyRequired: true }])
		} finally {
			await teardown()
		}
	})

	it('notifies again after a disconnect and reconnect on autoConnect: false sockets', async () => {
		const { sock, updates, warnSpy, receive, teardown } = await setup({}, { autoConnect: false, reconnect: false })
		try {
			void sock.connect().catch(() => {})
			await receive(makePasskeyNotification({ id: 'pk-conn-1' }))
			expect(updates.filter(u => u.passkeyRequired)).toHaveLength(1)
			expect(warnSpy).toHaveBeenCalledTimes(1)

			await sock.disconnect()
			void sock.connect().catch(() => {})

			await receive(makePasskeyNotification({ id: 'pk-conn-2' }))
			expect(updates.filter(u => u.passkeyRequired)).toHaveLength(2)
			expect(warnSpy).toHaveBeenCalledTimes(2)
		} finally {
			await teardown()
		}
	})
})
