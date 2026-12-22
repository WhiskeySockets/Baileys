import { jest } from '@jest/globals'
import P from 'pino'
import { proto } from 'protococktail'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { CacheStore, GroupMetadata, WAMessage } from '../../Types'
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

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { initAuthCreds } = await import('../../Utils/auth-utils')
const { encodeWAMessage, unixTimestampSeconds } = await import('../../Utils/generics')
const { decodeBinaryNode } = await import('../../WABinary')

const ME_PN = '15550000001:4@s.whatsapp.net'
const ME_LID = '100000000000001:4@lid'
const GROUP = '120363000000000001@g.us'
const ADMIN = '200000000000001@lid'
const MEMBER = '200000000000002@lid'

const METADATA: GroupMetadata = {
	id: GROUP,
	owner: undefined,
	subject: 'Announcements',
	announce: true,
	participants: [{ id: ADMIN, admin: 'admin' }, { id: MEMBER }]
}

const decodeSentFrame = async (frame: Uint8Array): Promise<BinaryNode> => {
	for (const introSize of [0, 4]) {
		const length = (frame[introSize]! << 16) | (frame[introSize + 1]! << 8) | frame[introSize + 2]!
		if (length === frame.length - introSize - 3) {
			return decodeBinaryNode(Buffer.from(frame.subarray(introSize + 3)))
		}
	}

	throw new Error('unrecognised frame')
}

const setup = async (
	decrypted: proto.IMessage,
	dropNonAdminMessages?: boolean,
	placeholderResendCache?: CacheStore
) => {
	const creds = initAuthCreds()
	creds.me = { id: ME_PN, lid: ME_LID, name: 'Me' }
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		logger: P({ level: 'silent' }),
		markOnlineOnConnect: false,
		dropNonAdminMessages,
		...(placeholderResendCache ? { placeholderResendCache } : {}),
		cachedGroupMetadata: async () => METADATA,
		auth: { creds, keys: { get: async () => ({}), set: async () => {} } },
		makeSignalRepository: (auth, logger, pnFromLIDUSync) => ({
			...DEFAULT_CONNECTION_CONFIG.makeSignalRepository(auth, logger, pnFromLIDUSync),
			validateSession: async () => ({ exists: true }),
			decryptMessage: async () => encodeWAMessage(decrypted),
			decryptGroupMessage: async () => encodeWAMessage(decrypted)
		})
	})
	await sock.signalRepository.lidMapping.storeLIDPNMappings([{ lid: ME_LID, pn: ME_PN }])

	const upserts: WAMessage[] = []
	sock.ev.on('messages.upsert', ({ messages }) => upserts.push(...messages))
	const ws = sock.ws as unknown as FakeSocketClient
	const [handleMessage] = sock.ws.listeners('CB:message') as Array<(node: BinaryNode) => Promise<void>>

	return {
		upserts,
		handleMessage: handleMessage!,
		sentNodes: () => Promise.all(ws.sent.map(decodeSentFrame)),
		end: async () => {
			sock.messageRetryManager?.clear()
			await sock.end(undefined)
		}
	}
}

const groupMessage = (id: string, participant: string): BinaryNode => ({
	tag: 'message',
	attrs: { id, from: GROUP, participant, addressing_mode: 'lid', type: 'text', t: String(unixTimestampSeconds()) },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: new Uint8Array([1]) }]
})

describe('dropNonAdminMessages', () => {
	it('acks a member message in an admin-only group without emitting it', async () => {
		const client = await setup({ conversation: 'hi' }, true)
		try {
			await client.handleMessage(groupMessage('member-1', MEMBER))
			await client.handleMessage(groupMessage('admin-1', ADMIN))

			expect(client.upserts.map(m => m.key.id)).toEqual(['admin-1'])
			const answers = (await client.sentNodes()).filter(n => n.attrs.id === 'member-1')
			expect(answers.map(n => n.tag)).toEqual(['ack'])
			expect(answers[0]!.attrs.error).toBeUndefined()
		} finally {
			await client.end()
		}
	})

	it('emits member messages by default', async () => {
		const client = await setup({ conversation: 'hi' })
		try {
			await client.handleMessage(groupMessage('member-1', MEMBER))
			expect(client.upserts.map(m => m.key.id)).toEqual(['member-1'])
		} finally {
			await client.end()
		}
	})

	it('drops a member message that the phone resends', async () => {
		const resent = (id: string, participant: string, topLevelOnly = false) => ({
			placeholderMessageResendResponse: {
				webMessageInfoBytes: proto.WebMessageInfo.encode({
					key: { remoteJid: GROUP, fromMe: false, id, ...(topLevelOnly ? {} : { participant }) },
					participant,
					message: { conversation: 'hi' },
					messageTimestamp: unixTimestampSeconds()
				}).finish()
			}
		})
		// saved by phone number, which the group's list of LIDs can't be compared with
		const saved = new Map<string, unknown>([
			[
				'member-2',
				{ key: { remoteJid: GROUP, fromMe: false, id: 'member-2', participant: '15550000002@s.whatsapp.net' } }
			]
		])
		const client = await setup(
			{
				protocolMessage: {
					type: proto.Message.ProtocolMessage.Type.PEER_DATA_OPERATION_REQUEST_RESPONSE_MESSAGE,
					peerDataOperationRequestResponseMessage: {
						stanzaId: 'pdo-1',
						peerDataOperationResult: [
							resent('member-1', MEMBER),
							resent('member-2', MEMBER),
							resent('member-3', MEMBER, true),
							resent('admin-1', ADMIN)
						]
					}
				}
			},
			true,
			{
				get: async <T>(key: string) => saved.get(key) as T | undefined,
				set: async (key: string, value: unknown) => void saved.set(key, value),
				del: async (key: string) => void saved.delete(key),
				flushAll: async () => saved.clear()
			} as CacheStore
		)
		try {
			await client.handleMessage({
				tag: 'message',
				attrs: {
					id: 'peer-1',
					from: '15550000001:0@s.whatsapp.net',
					category: 'peer',
					type: 'text',
					t: String(unixTimestampSeconds())
				},
				content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([1]) }]
			})

			const ids = client.upserts.map(m => m.key.id)
			expect(ids).toContain('admin-1')
			expect(ids).not.toContain('member-1')
			expect(ids).not.toContain('member-2')
			expect(ids).not.toContain('member-3')
		} finally {
			await client.end()
		}
	})
})
