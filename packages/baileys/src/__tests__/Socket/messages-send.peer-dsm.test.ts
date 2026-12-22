import { jest } from '@jest/globals'
import P from 'pino'
import { proto } from 'protococktail'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { SignalDataTypeMap, SignalKeyStore } from '../../Types'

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
	send(_data: Uint8Array | string, cb?: (err?: Error) => void) {
		cb?.()
		return true
	}
}

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { requestAppStateKeys } = await import('../../Utils/app-state')
const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { initAuthCreds } = await import('../../Utils/auth-utils')
const { unpadRandomMax16 } = await import('../../Utils/generics')
const { jidNormalizedUser } = await import('../../WABinary')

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
})
