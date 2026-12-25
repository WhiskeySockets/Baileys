import { proto } from 'protococktail'
import {
	generateStatusMentionMessage,
	getStatusMention,
	getStatusMentionMetaAttrs,
	isGroupStatusMessage,
	isGroupStatusStanza,
	wrapGroupStatusMessage
} from '../../Utils/group-status'
import { generateWAMessageFromContent } from '../../Utils/messages'

const group = '120363000000000000@g.us'
const statusKey = { remoteJid: 'status@broadcast', fromMe: true, id: 'STATUS_ID' }

describe('wrapGroupStatusMessage', () => {
	it('wraps media, keeps messageContextInfo outside and marks the context info', () => {
		const secret = new Uint8Array(32).fill(7)
		const wrapped = wrapGroupStatusMessage({
			imageMessage: { caption: 'pic' },
			messageContextInfo: { messageSecret: secret }
		})

		expect(wrapped.messageContextInfo?.messageSecret).toBe(secret)
		expect(wrapped.groupStatusMessageV2?.message?.imageMessage?.caption).toBe('pic')
		expect(wrapped.groupStatusMessageV2?.message?.imageMessage?.contextInfo?.isGroupStatus).toBe(true)
		expect(wrapped.groupStatusMessageV2?.message?.messageContextInfo).toBeUndefined()

		const roundTrip = proto.Message.decode(proto.Message.encode(wrapped).finish())
		expect(roundTrip.groupStatusMessageV2?.message?.imageMessage?.contextInfo?.isGroupStatus).toBe(true)
	})

	it('turns a bare conversation into extended text so it can carry the flag', () => {
		const wrapped = wrapGroupStatusMessage({ conversation: 'hi' })
		expect(wrapped.groupStatusMessageV2?.message).toEqual({
			extendedTextMessage: { text: 'hi', contextInfo: { isGroupStatus: true } }
		})
	})

	it.each([
		['reaction', { reactionMessage: { key: { id: 'x' }, text: 'a' } }],
		['revoke', { protocolMessage: { key: { id: 'x' }, type: proto.Message.ProtocolMessage.Type.REVOKE } }],
		['already wrapped', { groupStatusMessageV2: { message: { conversation: 'x' } } }],
		['comment', { commentMessage: { targetMessageKey: { id: 'x' }, message: { conversation: 'a' } } }]
	])('leaves a %s unchanged', (_, message) => {
		expect(wrapGroupStatusMessage(message)).toBe(message)
	})

	it('does not modify the caller content', () => {
		const imageMessage: proto.Message.IImageMessage = { caption: 'pic', contextInfo: { stanzaId: 'q' } }
		const message = { imageMessage }
		const wrapped = wrapGroupStatusMessage(message)

		expect(wrapped.groupStatusMessageV2?.message?.imageMessage?.contextInfo).toEqual({
			stanzaId: 'q',
			isGroupStatus: true
		})
		expect(message.imageMessage).toBe(imageMessage)
		expect(imageMessage.contextInfo).toEqual({ stanzaId: 'q' })
	})

	it('marks the media inside a view once wrapper', () => {
		const imageMessage: proto.Message.IImageMessage = { caption: 'once', viewOnce: true }
		const wrapped = wrapGroupStatusMessage({ viewOnceMessage: { message: { imageMessage } } })

		const roundTrip = proto.Message.decode(proto.Message.encode(wrapped).finish())
		const inner = roundTrip.groupStatusMessageV2?.message?.viewOnceMessage?.message?.imageMessage
		expect(inner?.caption).toBe('once')
		expect(inner?.contextInfo?.isGroupStatus).toBe(true)
		expect(imageMessage.contextInfo).toBeUndefined()
	})

	it('marks a post that mentions a group', () => {
		const wrapped = wrapGroupStatusMessage({
			groupMentionedMessage: { message: { extendedTextMessage: { text: 'x' } } }
		})
		const inner = wrapped.groupStatusMessageV2?.message?.groupMentionedMessage?.message
		expect(inner?.extendedTextMessage?.contextInfo?.isGroupStatus).toBe(true)
	})

	it('leaves a protocol message inside an ephemeral wrapper unwrapped', () => {
		const content = {
			ephemeralMessage: {
				message: {
					protocolMessage: { type: proto.Message.ProtocolMessage.Type.EPHEMERAL_SETTING, ephemeralExpiration: 86400 }
				}
			}
		}
		expect(wrapGroupStatusMessage(content)).toBe(content)
	})

	it('still wraps a post inside an ephemeral wrapper', () => {
		const wrapped = wrapGroupStatusMessage({ ephemeralMessage: { message: { extendedTextMessage: { text: 'eph' } } } })
		expect(wrapped.groupStatusMessageV2?.message?.ephemeralMessage?.message?.extendedTextMessage?.text).toBe('eph')
	})
})

describe('generateWAMessageFromContent with groupStatus', () => {
	it('wraps the post and marks the message', () => {
		const msg = generateWAMessageFromContent(
			group,
			{ extendedTextMessage: { text: 'post' } },
			{ userJid: '1@s.whatsapp.net', groupStatus: true }
		)
		expect(msg.isGroupStatus).toBe(true)
		expect(msg.message?.groupStatusMessageV2?.message?.extendedTextMessage?.text).toBe('post')
		expect(isGroupStatusMessage(msg)).toBe(true)
	})

	it('keeps the flag when regenerating an already wrapped post', () => {
		const msg = generateWAMessageFromContent(
			group,
			{ groupStatusMessageV2: { message: { extendedTextMessage: { text: 'stored' } } } },
			{ userJid: '1@s.whatsapp.net', groupStatus: true }
		)
		expect(msg.isGroupStatus).toBe(true)
		expect(msg.message?.groupStatusMessageV2?.message?.groupStatusMessageV2).toBeFalsy()
	})

	it('does not flag an addon such as a reaction', () => {
		const msg = generateWAMessageFromContent(
			group,
			{ reactionMessage: { key: statusKey, text: 'x' } },
			{ userJid: '1@s.whatsapp.net', groupStatus: true }
		)
		expect(msg.isGroupStatus).toBeUndefined()
	})

	it('refuses a non-group jid', () => {
		expect(() =>
			generateWAMessageFromContent(
				'1@s.whatsapp.net',
				{ conversation: 'x' },
				{ userJid: '1@s.whatsapp.net', groupStatus: true }
			)
		).toThrow('Group statuses can only be sent to a group')
	})
})

describe('isGroupStatusStanza', () => {
	it.each([
		[{ tag: 'status', attrs: { from: group } }, true],
		[{ tag: 'message', attrs: { from: group }, content: [{ tag: 'meta', attrs: { is_group_status: 'true' } }] }, true],
		[
			{ tag: 'message', attrs: { from: group }, content: [{ tag: 'meta', attrs: { is_group_status: 'false' } }] },
			false
		],
		[{ tag: 'message', attrs: { from: group } }, false],
		[{ tag: 'status', attrs: { from: 'status@broadcast' } }, false]
	])('classifies %j', (node, expected) => {
		expect(isGroupStatusStanza(node)).toBe(expected)
	})
})

describe('status mention notices', () => {
	it('builds a group notice that round-trips through getStatusMention', () => {
		const notice = generateStatusMentionMessage(statusKey, group)
		expect(getStatusMentionMetaAttrs(group)).toEqual({ is_group_status_mention: 'true' })

		const decoded = proto.Message.decode(proto.Message.encode(notice).finish())
		expect(getStatusMention(decoded)).toMatchObject({ statusId: 'STATUS_ID', isGroupMention: true })
	})

	it('builds a user notice', () => {
		const notice = generateStatusMentionMessage(statusKey, '1@s.whatsapp.net')
		expect(notice.statusMentionMessage?.message?.protocolMessage?.type).toBe(
			proto.Message.ProtocolMessage.Type.STATUS_MENTION_MESSAGE
		)
		expect(getStatusMentionMetaAttrs('1@s.whatsapp.net')).toEqual({ is_status_mention: 'true' })
		expect(getStatusMention(notice)).toMatchObject({ statusId: 'STATUS_ID', isGroupMention: false })
	})

	it('returns undefined for other messages', () => {
		expect(getStatusMention({ conversation: 'x' })).toBeUndefined()
	})
})
