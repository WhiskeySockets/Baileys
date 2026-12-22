import { jest } from '@jest/globals'
import P from 'pino'
import { proto } from 'protococktail'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { WAMessage } from '../../Types'
import { placeholderState } from '../../Utils/placeholder-resend'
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
const { decodeBinaryNode, isJidGroup } = await import('../../WABinary')

const ME_PN = '15550000001:4@s.whatsapp.net'
const ME_PRIMARY_PN = '15550000001:0@s.whatsapp.net'
const ME_LID = '100000000000001:4@lid'
const ME_PRIMARY_LID = '100000000000001:0@lid'
const ALICE = '15550000002@s.whatsapp.net'
const BOB = '15550000003@s.whatsapp.net'
const GROUP = '120363000000000001@g.us'
const SENDER_LID = '200000000000002:2@lid'

const decodeSentFrame = async (frame: Uint8Array): Promise<BinaryNode> => {
	for (const introSize of [0, 4]) {
		const length = (frame[introSize]! << 16) | (frame[introSize + 1]! << 8) | frame[introSize + 2]!
		if (length === frame.length - introSize - 3) {
			return decodeBinaryNode(Buffer.from(frame.subarray(introSize + 3)))
		}
	}

	throw new Error('unrecognised frame')
}

const setup = async (shouldIgnoreJid: (jid: string) => boolean, decryptedMessage: proto.IMessage) => {
	const creds = initAuthCreds()
	creds.me = { id: ME_PN, lid: ME_LID, name: 'Me' }
	const decryptSpy = jest.fn(async () => encodeWAMessage(decryptedMessage))
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		logger: P({ level: 'silent' }),
		markOnlineOnConnect: false,
		retryRequestDelayMs: 0,
		shouldIgnoreJid,
		auth: { creds, keys: { get: async () => ({}), set: async () => {} } },
		makeSignalRepository: (auth, logger, pnFromLIDUSync) => ({
			...DEFAULT_CONNECTION_CONFIG.makeSignalRepository(auth, logger, pnFromLIDUSync),
			validateSession: async () => ({ exists: true }),
			decryptMessage: decryptSpy
		})
	})
	await sock.signalRepository.lidMapping.storeLIDPNMappings([{ lid: ME_LID, pn: ME_PN }])

	const upserts: WAMessage[] = []
	sock.ev.on('messages.upsert', ({ messages }) => upserts.push(...messages))

	const ws = sock.ws as unknown as FakeSocketClient
	const sentNodes: BinaryNode[] = []
	const flushSent = async () => {
		while (sentNodes.length < ws.sent.length) {
			sentNodes.push(await decodeSentFrame(ws.sent[sentNodes.length]!))
		}

		return sentNodes
	}

	const [handleMessage] = sock.ws.listeners('CB:message') as Array<(node: BinaryNode) => Promise<void>>

	return {
		sock,
		upserts,
		decryptSpy,
		handleMessage: handleMessage!,
		flushSent,
		end: async () => {
			sock.messageRetryManager?.clear()
			await sock.end(undefined)
		}
	}
}

describe('shouldIgnoreJid handling for message stanzas (#2509)', () => {
	it.each([
		{ label: 'PN', from: ME_PRIMARY_PN },
		{ label: 'LID', from: ME_PRIMARY_LID }
	])(
		'does not drop own-account category="peer" PDO recovery messages ($label) when ignoring non-group JIDs',
		async ({ from }) => {
			const recoveredGroupMsg: proto.IWebMessageInfo = {
				key: { remoteJid: GROUP, fromMe: false, id: 'group-msg-1', participant: SENDER_LID },
				message: { conversation: 'recovered group text' },
				messageTimestamp: unixTimestampSeconds()
			}
			const peerPayload: proto.IMessage = {
				protocolMessage: {
					type: proto.Message.ProtocolMessage.Type.PEER_DATA_OPERATION_REQUEST_RESPONSE_MESSAGE,
					peerDataOperationRequestResponseMessage: {
						stanzaId: 'pdo-req-1',
						peerDataOperationResult: [
							{
								placeholderMessageResendResponse: {
									webMessageInfoBytes: proto.WebMessageInfo.encode(recoveredGroupMsg).finish()
								}
							}
						]
					}
				}
			}

			const client = await setup(jid => !isJidGroup(jid), peerPayload)
			try {
				await client.handleMessage({
					tag: 'message',
					attrs: { id: 'peer-pdo-1', from, category: 'peer', type: 'text', t: String(unixTimestampSeconds()) },
					content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([1]) }]
				})

				expect(client.decryptSpy).toHaveBeenCalledTimes(1)
				expect(
					client.upserts.some(m => m.key.id === 'group-msg-1' && m.message?.conversation === 'recovered group text')
				).toBe(true)
				const acks = (await client.flushSent()).filter(n => n.tag === 'ack' && n.attrs.id === 'peer-pdo-1')
				expect(acks).toHaveLength(0)
			} finally {
				await client.end()
			}
		}
	)

	it.each([true, false])('checks the recovered group before emitting a member tag (ignored: %s)', async ignored => {
		const bytes = proto.WebMessageInfo.encode({
			key: { remoteJid: GROUP, participant: SENDER_LID, id: 'tag', fromMe: false },
			messageTimestamp: unixTimestampSeconds(),
			message: {
				protocolMessage: {
					type: proto.Message.ProtocolMessage.Type.GROUP_MEMBER_LABEL_CHANGE,
					memberLabel: { label: 'A' }
				}
			}
		}).finish()
		const client = await setup(jid => ignored && jid === GROUP, {
			protocolMessage: {
				type: proto.Message.ProtocolMessage.Type.PEER_DATA_OPERATION_REQUEST_RESPONSE_MESSAGE,
				peerDataOperationRequestResponseMessage: {
					stanzaId: 'request',
					peerDataOperationResult: [{ placeholderMessageResendResponse: { webMessageInfoBytes: bytes } }]
				}
			}
		})
		placeholderState(client.sock.placeholderResendCache).requests.set('tag', {
			requestId: 'request',
			key: { remoteJid: GROUP, participant: SENDER_LID, id: 'tag', fromMe: false }
		})
		const update = jest.fn()
		client.sock.ev.on('group.member-tag.update', update)
		try {
			await client.handleMessage({
				tag: 'message',
				attrs: {
					id: 'response',
					from: ME_PRIMARY_PN,
					category: 'peer',
					type: 'text',
					t: String(unixTimestampSeconds())
				},
				content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([1]) }]
			})
			expect(client.decryptSpy).toHaveBeenCalledTimes(1)
			expect(update).toHaveBeenCalledTimes(ignored ? 0 : 1)
		} finally {
			await client.end()
		}
	})

	it('still ignores category="peer" messages from non-self senders when ignored by shouldIgnoreJid', async () => {
		const client = await setup(jid => !isJidGroup(jid), { conversation: 'spoofed' })
		try {
			await client.handleMessage({
				tag: 'message',
				attrs: { id: 'spoof-peer', from: ALICE, category: 'peer', type: 'text', t: String(unixTimestampSeconds()) },
				content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([1]) }]
			})

			expect(client.decryptSpy).not.toHaveBeenCalled()
			const acks = (await client.flushSent()).filter(n => n.tag === 'ack' && n.attrs.id === 'spoof-peer')
			expect(acks).toHaveLength(1)
			// ignoring a chat is not an error
			expect(acks[0]!.attrs.error).toBeUndefined()
		} finally {
			await client.end()
		}
	})

	it('evaluates shouldIgnoreJid against recipient for own-device 1:1 messages and retries', async () => {
		const dsm: proto.IMessage = {
			deviceSentMessage: {
				destinationJid: ALICE,
				message: { conversation: 'retried from phone' }
			}
		}

		// Allowlist permitting only ALICE
		const allowAlice = await setup(jid => jid !== ALICE, dsm)
		try {
			await allowAlice.handleMessage({
				tag: 'message',
				attrs: {
					id: 'own-retry-alice',
					from: ME_PRIMARY_PN,
					recipient: ALICE,
					type: 'text',
					t: String(unixTimestampSeconds())
				},
				content: [{ tag: 'enc', attrs: { v: '2', type: 'pkmsg', count: '1' }, content: new Uint8Array([1]) }]
			})

			expect(allowAlice.decryptSpy).toHaveBeenCalledTimes(1)
			expect(allowAlice.upserts).toHaveLength(1)
			expect(allowAlice.upserts[0]!.key.remoteJid).toBe(ALICE)
		} finally {
			await allowAlice.end()
		}

		// Denylist ignoring BOB
		const ignoreBob = await setup(jid => jid === BOB, {
			deviceSentMessage: {
				destinationJid: BOB,
				message: { conversation: 'to ignored chat' }
			}
		})
		try {
			await ignoreBob.handleMessage({
				tag: 'message',
				attrs: {
					id: 'own-retry-bob',
					from: ME_PRIMARY_PN,
					recipient: BOB,
					type: 'text',
					t: String(unixTimestampSeconds())
				},
				content: [{ tag: 'enc', attrs: { v: '2', type: 'pkmsg', count: '1' }, content: new Uint8Array([1]) }]
			})

			expect(ignoreBob.decryptSpy).not.toHaveBeenCalled()
			expect(ignoreBob.upserts).toHaveLength(0)
		} finally {
			await ignoreBob.end()
		}
	})

	it('still processes group retry resends (pkmsg) when ignoring non-group JIDs', async () => {
		const client = await setup(jid => !isJidGroup(jid), { conversation: 'group retry payload' })
		try {
			await client.handleMessage({
				tag: 'message',
				attrs: {
					id: 'group-retry-1',
					from: GROUP,
					participant: SENDER_LID,
					type: 'text',
					t: String(unixTimestampSeconds())
				},
				content: [{ tag: 'enc', attrs: { v: '2', type: 'pkmsg', count: '1' }, content: new Uint8Array([1]) }]
			})

			expect(client.decryptSpy).toHaveBeenCalledTimes(1)
			expect(client.upserts).toHaveLength(1)
			expect(client.upserts[0]!.key.remoteJid).toBe(GROUP)
		} finally {
			await client.end()
		}
	})
})
