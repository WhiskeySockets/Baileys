import { jest } from '@jest/globals'
import P from 'pino'
import { proto } from 'protococktail'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { SignalDataTypeMap, SignalKeyStore } from '../../Types'

const sentFrames: Buffer[] = []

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
		if (typeof data !== 'string') sentFrames.push(Buffer.from(data))
		cb?.()
		return true
	}
}

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { requestAppStateKeys } = await import('../../Utils/app-state')
const { DEFAULT_CONNECTION_CONFIG, NOISE_WA_HEADER } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { initAuthCreds } = await import('../../Utils/auth-utils')
const { unpadRandomMax16 } = await import('../../Utils/generics')
const { getMessageReportingToken } = await import('../../Utils/reporting-utils')
const { decodeBinaryNode, getBinaryNodeChild, jidDecode, jidNormalizedUser } = await import('../../WABinary')

const ME_PN = '5511999999999:4@s.whatsapp.net'
const ME_PRIMARY = '5511999999999@s.whatsapp.net'
const ME_LID = '123456789012345:4@lid'
const REMOTE_PN = '5511888888888@s.whatsapp.net'

const makeMemoryKeys = (): SignalKeyStore => {
	const data: Record<string, Record<string, unknown>> = {}
	return {
		get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
			const out: { [id: string]: SignalDataTypeMap[T] } = {}
			for (const id of ids) {
				const value = data[type]?.[id]
				if (value !== undefined) out[id] = value as SignalDataTypeMap[T]
			}

			return out
		},
		set: async values => {
			for (const [type, entries] of Object.entries(values)) {
				data[type] ||= {}
				for (const [id, value] of Object.entries(entries || {})) {
					if (value === null) delete data[type][id]
					else data[type][id] = value
				}
			}
		}
	}
}

jest.setTimeout(60_000)

describe('peer category message encryption', () => {
	it('sends category=peer protocol messages directly without wrapping in deviceSentMessage', async () => {
		const creds = initAuthCreds()
		creds.me = { id: ME_PN, lid: ME_LID, name: 'Me' }
		const encrypted: { jid: string; message: proto.IMessage }[] = []

		const sock = makeWASocket({
			...DEFAULT_CONNECTION_CONFIG,
			logger: P({ level: 'silent' }),
			markOnlineOnConnect: false,
			auth: { creds, keys: makeMemoryKeys() },
			makeSignalRepository: (auth, logger, pnFromLIDUSync) => ({
				...DEFAULT_CONNECTION_CONFIG.makeSignalRepository(auth, logger, pnFromLIDUSync),
				validateSession: async () => ({ exists: true }),
				encryptMessage: async ({ jid, data }) => {
					encrypted.push({ jid, message: proto.Message.decode(unpadRandomMax16(data)) })
					return { type: 'msg' as const, ciphertext: new Uint8Array([1, 2, 3]) }
				}
			})
		})

		try {
			await sock.sendPeerDataOperationMessage({
				peerDataOperationRequestType: proto.Message.PeerDataOperationRequestType.PLACEHOLDER_MESSAGE_RESEND,
				placeholderMessageResendRequest: [{ messageKey: { remoteJid: ME_PRIMARY, id: 'msg-1' } }]
			})

			expect(encrypted).toHaveLength(1)
			expect(encrypted[0]!.jid).toBe(jidNormalizedUser(ME_PN))
			expect(encrypted[0]!.message.deviceSentMessage).toBeFalsy()
			expect(encrypted[0]!.message.protocolMessage?.type).toBe(
				proto.Message.ProtocolMessage.Type.PEER_DATA_OPERATION_REQUEST_MESSAGE
			)
		} finally {
			await sock.end(undefined)
		}
	})

	it('sends APP_STATE_SYNC_KEY_REQUEST as category=peer with decoded keyIds', async () => {
		const creds = initAuthCreds()
		creds.me = { id: ME_PN, lid: ME_LID, name: 'Me' }
		const encrypted: { jid: string; message: proto.IMessage }[] = []

		const sock = makeWASocket({
			...DEFAULT_CONNECTION_CONFIG,
			logger: P({ level: 'silent' }),
			markOnlineOnConnect: false,
			auth: { creds, keys: makeMemoryKeys() },
			makeSignalRepository: (auth, logger, pnFromLIDUSync) => ({
				...DEFAULT_CONNECTION_CONFIG.makeSignalRepository(auth, logger, pnFromLIDUSync),
				validateSession: async () => ({ exists: true }),
				encryptMessage: async ({ jid, data }) => {
					encrypted.push({ jid, message: proto.Message.decode(unpadRandomMax16(data)) })
					return { type: 'msg' as const, ciphertext: new Uint8Array([1, 2, 3]) }
				}
			})
		})

		try {
			const keyA = Buffer.from('missing-key-a').toString('base64')
			const keyB = Buffer.from('missing-key-b').toString('base64')
			const msgId = await requestAppStateKeys(sock.ev, [keyA, keyB])

			expect(msgId).toBeTruthy()
			expect(encrypted).toHaveLength(1)
			expect(encrypted[0]!.jid).toBe(jidNormalizedUser(ME_PN))
			expect(encrypted[0]!.message.deviceSentMessage).toBeFalsy()
			expect(encrypted[0]!.message.protocolMessage?.type).toBe(
				proto.Message.ProtocolMessage.Type.APP_STATE_SYNC_KEY_REQUEST
			)
			const requested = encrypted[0]!.message.protocolMessage?.appStateSyncKeyRequest?.keyIds ?? []
			expect(requested.map(entry => Buffer.from(entry.keyId!).toString('base64'))).toEqual([keyA, keyB])
		} finally {
			await sock.end(undefined)
		}
	})

	it('still wraps non-peer messages to own devices in deviceSentMessage', async () => {
		const creds = initAuthCreds()
		creds.me = { id: ME_PN, lid: ME_LID, name: 'Me' }
		const encrypted: { jid: string; message: proto.IMessage }[] = []
		const devices = new Map<string, unknown>([
			[ME_PRIMARY, [{ user: '5511999999999', server: 's.whatsapp.net', device: 0 }]],
			[REMOTE_PN, [{ user: '5511888888888', server: 's.whatsapp.net', device: 0 }]]
		])

		const sock = makeWASocket({
			...DEFAULT_CONNECTION_CONFIG,
			logger: P({ level: 'silent' }),
			markOnlineOnConnect: false,
			auth: { creds, keys: makeMemoryKeys() },
			userDevicesCache: {
				get: <T>(key: string) => devices.get(key) as T | undefined,
				set: async (key: string, value: unknown) => void devices.set(key, value),
				del: async (key: string) => void devices.delete(key),
				flushAll: async () => devices.clear()
			},
			makeSignalRepository: (auth, logger) => ({
				// no server answers here, so the LID lookup must not wait for one
				...DEFAULT_CONNECTION_CONFIG.makeSignalRepository(auth, logger, async () => []),
				validateSession: async () => ({ exists: true }),
				encryptMessage: async ({ jid, data }) => {
					encrypted.push({ jid, message: proto.Message.decode(unpadRandomMax16(data)) })
					return { type: 'msg' as const, ciphertext: new Uint8Array([1, 2, 3]) }
				}
			})
		})

		try {
			await sock.relayMessage(REMOTE_PN, { conversation: 'hello' }, {})

			expect(encrypted).toHaveLength(2)

			const ownCopy = encrypted.find(entry => entry.jid === ME_PRIMARY)
			const recipientCopy = encrypted.find(entry => entry.jid === REMOTE_PN)

			expect(ownCopy).toBeDefined()
			expect(ownCopy!.message.deviceSentMessage?.destinationJid).toBe(REMOTE_PN)
			expect(ownCopy!.message.deviceSentMessage?.message?.conversation).toBe('hello')

			expect(recipientCopy).toBeDefined()
			expect(recipientCopy!.message.deviceSentMessage).toBeFalsy()
			expect(recipientCopy!.message.conversation).toBe('hello')
		} finally {
			await sock.end(undefined)
		}
	})

	it.each([ME_PRIMARY, jidNormalizedUser(ME_LID)])('sends one copy per own device to %s', async chat => {
		const creds = initAuthCreds()
		creds.me = { id: ME_PN, lid: ME_LID, name: 'Me' }
		const encrypted: { jid: string; message: proto.IMessage }[] = []
		const { user, server } = jidDecode(chat)!
		// our phone, this connection and another linked device
		const devices = new Map<string, unknown>([[chat, [0, 4, 7].map(device => ({ user, server, device }))]])

		const sock = makeWASocket({
			...DEFAULT_CONNECTION_CONFIG,
			logger: P({ level: 'silent' }),
			markOnlineOnConnect: false,
			auth: { creds, keys: makeMemoryKeys() },
			userDevicesCache: {
				get: <T>(key: string) => devices.get(key) as T | undefined,
				set: async (key: string, value: unknown) => void devices.set(key, value),
				del: async (key: string) => void devices.delete(key),
				flushAll: async () => devices.clear()
			},
			makeSignalRepository: (auth, logger) => ({
				...DEFAULT_CONNECTION_CONFIG.makeSignalRepository(auth, logger, async () => []),
				validateSession: async () => ({ exists: true }),
				encryptMessage: async ({ jid, data }) => {
					encrypted.push({ jid, message: proto.Message.decode(unpadRandomMax16(data)) })
					return { type: 'msg' as const, ciphertext: new Uint8Array([1, 2, 3]) }
				}
			})
		})

		try {
			await sock.relayMessage(chat, { conversation: 'note' }, {})

			expect(encrypted.map(({ jid }) => jid).sort()).toEqual([chat.replace('@', ':7@'), chat])
			for (const { message } of encrypted) {
				expect(message.deviceSentMessage?.destinationJid).toBe(chat)
				expect(message.deviceSentMessage?.message?.conversation).toBe('note')
			}
		} finally {
			await sock.end(undefined)
		}
	})

	it('encodes shared payload once across multi-device fan-out and reuses unpadded bytes for reporting token', async () => {
		const creds = initAuthCreds()
		creds.me = { id: ME_PN, lid: ME_LID, name: 'Me' }
		const encrypted: { jid: string; message: proto.IMessage }[] = []
		const devices = new Map<string, unknown>([
			[ME_PRIMARY, [{ user: '5511999999999', server: 's.whatsapp.net', device: 0 }]],
			[
				REMOTE_PN,
				[
					{ user: '5511888888888', server: 's.whatsapp.net', device: 0 },
					{ user: '5511888888888', server: 's.whatsapp.net', device: 1 },
					{ user: '5511888888888', server: 's.whatsapp.net', device: 2 }
				]
			]
		])

		const sock = makeWASocket({
			...DEFAULT_CONNECTION_CONFIG,
			logger: P({ level: 'silent' }),
			markOnlineOnConnect: false,
			auth: { creds, keys: makeMemoryKeys() },
			userDevicesCache: {
				get: <T>(key: string) => devices.get(key) as T | undefined,
				set: async (key: string, value: unknown) => void devices.set(key, value),
				del: async (key: string) => void devices.delete(key),
				flushAll: async () => devices.clear()
			},
			makeSignalRepository: (auth, logger) => ({
				...DEFAULT_CONNECTION_CONFIG.makeSignalRepository(auth, logger, async () => []),
				validateSession: async () => ({ exists: true }),
				encryptMessage: async ({ jid, data }) => {
					encrypted.push({ jid, message: proto.Message.decode(unpadRandomMax16(data)) })
					return { type: 'msg' as const, ciphertext: new Uint8Array([1, 2, 3]) }
				}
			})
		})

		sentFrames.length = 0

		const encodeSpy = jest.spyOn(proto.Message, 'encode')
		try {
			const msg: proto.IMessage = {
				conversation: 'fan-out hello',
				messageContextInfo: { messageSecret: Buffer.alloc(32, 9) }
			}
			const msgId = await sock.relayMessage(REMOTE_PN, msg, {})

			// 4 total devices (3 remote sharing `msg` + 1 own DSM): top-level encode runs only twice
			// (1 shared for the 3 remote devices + reporting token, and 1 for the DSM wrapper), not 5 times
			expect(encrypted).toHaveLength(4)
			const topLevelEncodes = encodeSpy.mock.calls.filter(([, writer]) => writer === undefined)
			expect(topLevelEncodes).toHaveLength(2)

			const rawFrame = sentFrames[0]!
			const sentStanza = await decodeBinaryNode(rawFrame.subarray(NOISE_WA_HEADER.length + 3))
			const reportingNode = getBinaryNodeChild(sentStanza, 'reporting')
			const expected = await getMessageReportingToken(proto.Message.encode(msg).finish(), msg, {
				id: msgId,
				fromMe: true,
				remoteJid: REMOTE_PN
			})
			expect(reportingNode).toEqual(expected)
		} finally {
			encodeSpy.mockRestore()
			await sock.end(undefined)
		}
	})

	it('still encodes distinct per-recipient payloads when patchMessageBeforeSending customizes each device', async () => {
		const creds = initAuthCreds()
		creds.me = { id: ME_PN, lid: ME_LID, name: 'Me' }
		const encrypted = new Map<string, proto.IMessage>()
		const devices = new Map<string, unknown>([
			[ME_PRIMARY, []],
			[
				REMOTE_PN,
				[
					{ user: '5511888888888', server: 's.whatsapp.net', device: 0 },
					{ user: '5511888888888', server: 's.whatsapp.net', device: 1 }
				]
			]
		])

		const sock = makeWASocket({
			...DEFAULT_CONNECTION_CONFIG,
			logger: P({ level: 'silent' }),
			markOnlineOnConnect: false,
			auth: { creds, keys: makeMemoryKeys() },
			patchMessageBeforeSending: (msg, jids) =>
				(jids ?? []).map(recipientJid => ({
					...msg,
					conversation: `for-${recipientJid}`,
					recipientJid
				})),
			userDevicesCache: {
				get: <T>(key: string) => devices.get(key) as T | undefined,
				set: async (key: string, value: unknown) => void devices.set(key, value),
				del: async (key: string) => void devices.delete(key),
				flushAll: async () => devices.clear()
			},
			makeSignalRepository: (auth, logger) => ({
				...DEFAULT_CONNECTION_CONFIG.makeSignalRepository(auth, logger, async () => []),
				validateSession: async () => ({ exists: true }),
				encryptMessage: async ({ jid, data }) => {
					encrypted.set(jid, proto.Message.decode(unpadRandomMax16(data)))
					return { type: 'msg' as const, ciphertext: new Uint8Array([1, 2, 3]) }
				}
			})
		})

		try {
			await sock.relayMessage(REMOTE_PN, { conversation: 'base' }, {})
			expect(encrypted.get('5511888888888@s.whatsapp.net')?.conversation).toBe('for-5511888888888@s.whatsapp.net')
			expect(encrypted.get('5511888888888:1@s.whatsapp.net')?.conversation).toBe('for-5511888888888:1@s.whatsapp.net')
		} finally {
			await sock.end(undefined)
		}
	})

	it('does not send the copy for our own devices when patchMessageBeforeSending changes and returns the same object', async () => {
		const creds = initAuthCreds()
		creds.me = { id: ME_PN, lid: ME_LID, name: 'Me' }
		const encrypted = new Map<string, proto.IMessage>()
		const devices = new Map<string, unknown>([
			[ME_PRIMARY, [{ user: '5511999999999', server: 's.whatsapp.net', device: 0 }]],
			[
				REMOTE_PN,
				[
					{ user: '5511888888888', server: 's.whatsapp.net', device: 0 },
					{ user: '5511888888888', server: 's.whatsapp.net', device: 1 }
				]
			]
		])

		const shared: proto.IMessage = { conversation: 'for us' }
		let onOwnCopy!: () => void
		const ownCopyEncoded = new Promise<void>(resolve => (onOwnCopy = resolve))

		const sock = makeWASocket({
			...DEFAULT_CONNECTION_CONFIG,
			logger: P({ level: 'silent' }),
			markOnlineOnConnect: false,
			auth: { creds, keys: makeMemoryKeys() },
			patchMessageBeforeSending: async (_, jids) => {
				// for our own device, or for the reporting token
				if (jids!.length < 2) return shared
				await ownCopyEncoded
				shared.conversation = 'for the others'
				return shared
			},
			userDevicesCache: {
				get: <T>(key: string) => devices.get(key) as T | undefined,
				set: async (key: string, value: unknown) => void devices.set(key, value),
				del: async (key: string) => void devices.delete(key),
				flushAll: async () => devices.clear()
			},
			makeSignalRepository: (auth, logger) => ({
				...DEFAULT_CONNECTION_CONFIG.makeSignalRepository(auth, logger, async () => []),
				validateSession: async () => ({ exists: true }),
				encryptMessage: async ({ jid, data }) => {
					encrypted.set(jid, proto.Message.decode(unpadRandomMax16(data)))
					if (jid === ME_PRIMARY) onOwnCopy()
					return { type: 'msg' as const, ciphertext: new Uint8Array([1, 2, 3]) }
				}
			})
		})

		try {
			await sock.relayMessage(REMOTE_PN, { conversation: 'base' }, {})
			expect(encrypted.get(ME_PRIMARY)?.conversation).toBe('for us')
			expect(encrypted.get('5511888888888@s.whatsapp.net')?.conversation).toBe('for the others')
			expect(encrypted.get('5511888888888:1@s.whatsapp.net')?.conversation).toBe('for the others')
		} finally {
			await sock.end(undefined)
		}
	})
})
