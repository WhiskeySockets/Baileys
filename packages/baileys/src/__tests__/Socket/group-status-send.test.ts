import { jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import P from 'pino'
import { proto } from '../../../WAProto/index.js'
import { makeEventBuffer } from '../../Utils/event-buffer'
import { unpadRandomMax16 } from '../../Utils/generics'
import { type BinaryNode, getBinaryNodeChild, getBinaryNodeChildBuffer, getBinaryNodeChildren } from '../../WABinary'

const me = '11111:1@s.whatsapp.net'
const group = '33333@g.us'
const otherGroup = '44444@g.us'
const viewer = '55555@s.whatsapp.net'
const author = '66666@s.whatsapp.net'
const sendNode = jest.fn<(node: BinaryNode) => Promise<void>>()
const registerConnectionEndHandler = jest.fn<(handler: () => void) => void>()
const registerSocketEndHandler = jest.fn<(handler: () => void) => void>()

jest.unstable_mockModule('../../Socket/newsletter', () => ({
	makeNewsletterSocket: () => ({
		authState: {
			creds: { me: { id: me } },
			keys: {
				get: async (type: string, ids: string[]) =>
					type === 'tctoken'
						? Object.fromEntries(ids.map(id => [id, { senderTimestamp: Math.floor(Date.now() / 1000) }]))
						: {},
				set: async () => {}
			}
		},
		groupMetadata: async () => ({ addressingMode: 'pn', participants: [] }),
		signalRepository: {
			lidMapping: { getLIDForPN: async () => null },
			validateSession: async () => ({ exists: true }),
			encryptMessage: async ({ data }: { data: Uint8Array }) => ({ type: 'msg', ciphertext: data }),
			encryptGroupMessage: async ({ data }: { data: Uint8Array }) => ({ ciphertext: data })
		},
		serverProps: {},
		ev: makeEventBuffer(P({ level: 'silent' })),
		ws: new EventEmitter(),
		messageMutex: { mutex: async <T>(_: string, fn: () => Promise<T>) => fn() },
		upsertMessage: jest.fn(),
		learnUsernames: jest.fn(),
		onUnexpectedError: jest.fn(),
		registerSocketEndHandler,
		registerConnectionEndHandler,
		sendNode,
		messageSecretStore: { remember: jest.fn(), get: async () => undefined, forget: jest.fn() }
	})
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeMessagesRecvSocket } = await import('../../Socket/messages-recv')

/** encryptGroupMessage is an identity mock, so the group <enc> holds the padded proto */
const decodeGroupPayload = (node: BinaryNode | undefined) =>
	proto.Message.decode(unpadRandomMax16(getBinaryNodeChildBuffer(node, 'enc')!))

const sentTo = (jid: string) => sendNode.mock.calls.map(([node]) => node).filter(node => node.attrs.to === jid)

describe('sending group statuses', () => {
	let sock: ReturnType<typeof makeMessagesRecvSocket>

	beforeEach(async () => {
		sendNode.mockResolvedValue(undefined)
		sock = makeMessagesRecvSocket({
			...DEFAULT_CONNECTION_CONFIG,
			emitOwnEvents: false,
			logger: P({ level: 'silent' })
		})
		for (const user of ['11111', '55555']) {
			await sock.userDevicesCache.set(`${user}@s.whatsapp.net`, [])
		}
	})

	afterEach(() => {
		for (const [cleanup] of registerSocketEndHandler.mock.calls) cleanup()
		jest.resetAllMocks()
		jest.restoreAllMocks()
	})

	it('wraps a post in groupStatusMessageV2 and flags the stanza', async () => {
		const sent = await sock.sendMessage(group, { text: 'hello group' }, { groupStatus: true })

		expect(sent?.isGroupStatus).toBe(true)
		const node = sentTo(group)[0]
		expect(node?.attrs).toMatchObject({ to: group, type: 'text' })
		expect(getBinaryNodeChild(node, 'meta')?.attrs).toEqual({ is_group_status: 'true' })

		const payload = decodeGroupPayload(node)
		const inner = payload.groupStatusMessageV2?.message
		expect(inner?.extendedTextMessage?.text).toBe('hello group')
		expect(inner?.extendedTextMessage?.contextInfo?.isGroupStatus).toBe(true)
		expect(payload.extendedTextMessage).toBeNull()
		expect(payload.messageContextInfo?.messageSecret?.length).toBe(32)
		expect(inner?.messageContextInfo).toBeNull()
	})

	it('flags a resend of a stored post even without the option', async () => {
		const post = { groupStatusMessageV2: { message: { extendedTextMessage: { text: 'stored' } } } }
		await sock.relayMessage(group, post, { messageId: 'STORED_POST' })

		expect(getBinaryNodeChild(sentTo(group)[0], 'meta')?.attrs.is_group_status).toBe('true')
	})

	it('sends a reaction to a group status unwrapped, with the meta flag', async () => {
		const statusKey = { remoteJid: group, fromMe: false, id: 'STATUS_1', participant: author }
		const sent = await sock.sendMessage(group, { react: { key: statusKey, text: '\u{1F49A}' } }, { groupStatus: true })

		expect(sent?.isGroupStatus).toBeUndefined()
		const node = sentTo(group)[0]
		expect(getBinaryNodeChild(node, 'meta')?.attrs).toEqual({
			is_group_status: 'true',
			content_type: 'add_on'
		})
		const payload = decodeGroupPayload(node)
		expect(payload.groupStatusMessageV2).toBeNull()
		expect(payload.reactionMessage?.key?.id).toBe('STATUS_1')
		// the reaction is not wrapped, so the retry cache keeps the flag for resends
		expect(sock.messageRetryManager?.getRecentMessage(group, sent!.key.id!)?.groupStatus).toBe(true)
	})

	it('revokes another member status as admin with edit 8 and the meta flag', async () => {
		const statusKey = { remoteJid: group, fromMe: false, id: 'STATUS_2', participant: author }
		await sock.sendMessage(group, { delete: statusKey }, { groupStatus: true })

		const node = sentTo(group)[0]
		expect(node?.attrs.edit).toBe('8')
		expect(getBinaryNodeChild(node, 'meta')?.attrs).toEqual({ is_group_status: 'true' })
		const payload = decodeGroupPayload(node)
		expect(payload.protocolMessage?.type).toBe(proto.Message.ProtocolMessage.Type.REVOKE)
		expect(payload.protocolMessage?.key?.id).toBe('STATUS_2')
	})

	it('merges the flag into an existing meta node', async () => {
		await sock.sendMessage(
			group,
			{ poll: { name: 'Pick', values: ['a', 'b'], selectableCount: 1 } },
			{ groupStatus: true }
		)

		const metas = getBinaryNodeChildren(sentTo(group)[0], 'meta')
		expect(metas).toHaveLength(1)
		expect(metas[0]?.attrs).toMatchObject({ polltype: 'creation', is_group_status: 'true' })
	})

	it('rejects groupStatus outside a group', async () => {
		await expect(sock.sendMessage(viewer, { text: 'no' }, { groupStatus: true })).rejects.toMatchObject({
			output: { statusCode: 400 }
		})
		expect(sendNode).not.toHaveBeenCalled()
	})

	it('mentions a group and a user in a status and notifies both', async () => {
		const status = await sock.sendMessage(
			'status@broadcast',
			{ text: 'look' },
			{ statusJidList: [viewer], statusMentions: [otherGroup, viewer] }
		)

		const statusNode = sentTo('status@broadcast')[0]
		const mentioned = getBinaryNodeChild(getBinaryNodeChild(statusNode, 'meta'), 'mentioned_users')
		expect(getBinaryNodeChildren(mentioned, 'to').map(to => to.attrs.jid)).toEqual([otherGroup, viewer])

		const groupNotice = sentTo(otherGroup)[0]
		expect(getBinaryNodeChild(groupNotice, 'meta')?.attrs).toEqual({ is_group_status_mention: 'true' })
		const groupPayload = decodeGroupPayload(groupNotice)
		expect(groupPayload.groupStatusMentionMessage?.message?.protocolMessage).toMatchObject({
			type: proto.Message.ProtocolMessage.Type.STATUS_MENTION_MESSAGE,
			key: { remoteJid: 'status@broadcast', fromMe: true, id: status?.key.id }
		})

		const userNotice = sentTo(viewer).find(node => getBinaryNodeChild(node, 'meta')?.attrs.is_status_mention === 'true')
		expect(userNotice?.attrs).toMatchObject({ to: viewer, type: 'text' })
		expect(getBinaryNodeChild(userNotice, 'meta')?.attrs).toEqual({ is_status_mention: 'true' })
	})

	it('rejects a status mention that is not a user or group JID', async () => {
		await expect(
			sock.sendMessage('status@broadcast', { text: 'bad' }, { statusJidList: [viewer], statusMentions: ['not-a-jid'] })
		).rejects.toMatchObject({ output: { statusCode: 400 } })
		await expect(
			sock.sendMessage(
				'status@broadcast',
				{ text: 'bad' },
				{ statusJidList: [viewer], statusMentions: ['status@broadcast'] }
			)
		).rejects.toMatchObject({ output: { statusCode: 400 } })
		expect(sendNode).not.toHaveBeenCalled()
	})

	it('rejects more than five status mentions', async () => {
		const targets = ['1', '2', '3', '4', '5', '6'].map(n => `${n}@g.us`)
		await expect(
			sock.sendMessage('status@broadcast', { text: 'too many' }, { statusJidList: [viewer], statusMentions: targets })
		).rejects.toMatchObject({ output: { statusCode: 400 } })
	})

	it('sets mediatype on <enc type="skmsg"> for media group status posts', async () => {
		const mediaPost: proto.IMessage = {
			groupStatusMessageV2: {
				message: {
					imageMessage: {
						url: 'https://mmg.whatsapp.net/img',
						mimetype: 'image/jpeg',
						mediaKey: Buffer.alloc(32, 1),
						fileSha256: Buffer.alloc(32, 2),
						fileEncSha256: Buffer.alloc(32, 3),
						directPath: '/v/t62.7118-24/456'
					}
				}
			}
		}

		await sock.relayMessage(group, mediaPost, { messageId: 'GS_MEDIA_1', groupStatus: true })

		const node = sentTo(group)[0]
		expect(node?.attrs).toMatchObject({ to: group, type: 'media' })
		expect(getBinaryNodeChild(node, 'enc')?.attrs).toEqual({
			v: '2',
			type: 'skmsg',
			mediatype: 'image'
		})
		expect(getBinaryNodeChild(node, 'meta')?.attrs).toEqual({ is_group_status: 'true' })
	})

	it('auto-flags deletes and reactions for sent or received group statuses even without groupStatus: true', async () => {
		const posted = await sock.sendMessage(group, { text: 'my group status' }, { groupStatus: true })
		sendNode.mockClear()

		await sock.sendMessage(group, { delete: posted!.key })
		const ownDelete = sentTo(group)[0]
		expect(ownDelete?.attrs.edit).toBe('7')
		expect(getBinaryNodeChild(ownDelete, 'meta')?.attrs).toEqual({ is_group_status: 'true' })

		// Receive another member's group status via <status> stanza
		const recvStanza: BinaryNode = {
			tag: 'status',
			attrs: {
				from: group,
				participant: author,
				id: 'RECV_GS_1',
				type: 'text',
				t: Math.floor(Date.now() / 1000).toString()
			},
			content: [
				{
					tag: 'plaintext',
					attrs: {},
					content: proto.Message.encode({
						groupStatusMessageV2: { message: { extendedTextMessage: { text: 'member status' } } }
					}).finish()
				}
			]
		}
		sock.ws.emit('CB:status', recvStanza)
		await new Promise(resolve => setTimeout(resolve, 50))
		sendNode.mockClear()

		const recvKey = { remoteJid: group, fromMe: false, id: 'RECV_GS_1', participant: author }
		await sock.sendMessage(group, { react: { text: '\u{1F49A}', key: recvKey } })
		const autoReact = sentTo(group)[0]
		expect(getBinaryNodeChild(autoReact, 'meta')?.attrs).toEqual({
			is_group_status: 'true',
			content_type: 'add_on'
		})

		sendNode.mockClear()
		await sock.sendMessage(group, { delete: recvKey })
		const autoAdminDelete = sentTo(group)[0]
		expect(autoAdminDelete?.attrs.edit).toBe('8')
		expect(getBinaryNodeChild(autoAdminDelete, 'meta')?.attrs).toEqual({ is_group_status: 'true' })

		// Explicit groupStatus: false opts out of auto-flagging
		sendNode.mockClear()
		await sock.sendMessage(group, { delete: recvKey }, { groupStatus: false })
		expect(getBinaryNodeChild(sentTo(group)[0], 'meta')).toBeUndefined()

		// Ordinary group message delete is untouched
		sendNode.mockClear()
		await sock.sendMessage(group, {
			delete: { remoteJid: group, fromMe: false, id: 'NORMAL_GROUP_MSG', participant: author }
		})
		expect(getBinaryNodeChild(sentTo(group)[0], 'meta')).toBeUndefined()
	})

	it('rejects status mentions outside status@broadcast', async () => {
		await expect(sock.sendMessage(group, { text: 'no' }, { statusMentions: [otherGroup] })).rejects.toMatchObject({
			output: { statusCode: 400 }
		})
	})
})
