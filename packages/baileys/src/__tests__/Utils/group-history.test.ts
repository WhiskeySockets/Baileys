import { jest } from '@jest/globals'
import { createHmac, hkdfSync } from 'crypto'
import { promises as fs } from 'fs'
import { proto } from 'protococktail'
import { inflateSync } from 'zlib'
import type { WAMessage } from '../../Types'
import type { GroupHistoryMessage } from '../../Utils/group-history'
import {
	buildGroupHistoryReportingNode,
	buildPollAddOptionLists,
	compressGroupHistory,
	decodeGroupHistory,
	decodePollAddOptionMessage,
	decompressGroupHistory,
	downloadGroupHistoryBundle,
	encodeGroupHistory,
	encodePollAddOptionMessage,
	generateGroupHistoryReportingTokens,
	GROUP_HISTORY_MAX_RECORDS,
	GROUP_HISTORY_MIMETYPE,
	isGroupHistoryReceiver,
	processGroupHistoryBundle,
	selectGroupHistoryMessages,
	selectOutOfWindowPinnedMessages,
	toGroupHistoryWebMessageInfo,
	validateMessageHistoryBundle
} from '../../Utils/group-history'
import { encryptedStream } from '../../Utils/messages-media'
import { getReportingTokenContent } from '../../Utils/reporting-utils'

const GROUP = '120363000000000000@g.us'
const NOW = 1_800_000_000
const DAY = 24 * 60 * 60

const text = (id: string, t: number, extra: Partial<WAMessage> = {}): WAMessage => ({
	key: { remoteJid: GROUP, fromMe: false, id, participant: '111@lid' },
	message: { conversation: `msg ${id}` },
	messageTimestamp: t,
	...extra
})

describe('GroupHistory wire format', () => {
	it('puts messages in field 1 as length-delimited WebMessageInfo', () => {
		const info: proto.IWebMessageInfo = { key: { remoteJid: GROUP, id: 'A', fromMe: true }, messageTimestamp: 5 }
		const inner = proto.WebMessageInfo.encode(info).finish()
		const encoded = Buffer.from(encodeGroupHistory({ messages: [info] }))
		expect(encoded).toEqual(Buffer.concat([Buffer.from([0x0a, inner.length]), inner]))
	})

	it('round trips every field', () => {
		const history = {
			messages: [toGroupHistoryWebMessageInfo(text('A', NOW)), toGroupHistoryWebMessageInfo(text('B', NOW - 10))],
			uncountedAssociatedMessageLists: [
				{
					messages: [toGroupHistoryWebMessageInfo(text('C', NOW))],
					parentMessage: { remoteJid: GROUP, id: 'A', fromMe: false },
					associationType: proto.MessageAssociation.AssociationType.MEDIA_ALBUM
				}
			],
			commentMessages: [toGroupHistoryWebMessageInfo(text('D', NOW))],
			outOfWindowPinnedMessages: [toGroupHistoryWebMessageInfo(text('E', NOW - 90 * DAY))],
			themeMessage: toGroupHistoryWebMessageInfo(text('F', NOW))
		}
		const decoded = decodeGroupHistory(decompressGroupHistory(compressGroupHistory(encodeGroupHistory(history))))
		expect(decoded.messages.map(m => m.key?.id)).toEqual(['A', 'B'])
		expect(decoded.messages[0]!.message?.conversation).toBe('msg A')
		expect(decoded.uncountedAssociatedMessageLists).toHaveLength(1)
		expect(decoded.uncountedAssociatedMessageLists![0]!.messages[0]!.key?.id).toBe('C')
		expect(decoded.uncountedAssociatedMessageLists![0]!.parentMessage?.id).toBe('A')
		expect(decoded.uncountedAssociatedMessageLists![0]!.associationType).toBe(
			proto.MessageAssociation.AssociationType.MEDIA_ALBUM
		)
		expect(decoded.commentMessages![0]!.key?.id).toBe('D')
		expect(decoded.outOfWindowPinnedMessages![0]!.key?.id).toBe('E')
		expect(decoded.themeMessage?.key?.id).toBe('F')
	})

	it('compresses with zlib (RFC 1950), like fflate.zlibSync', () => {
		const raw = encodeGroupHistory({ messages: [toGroupHistoryWebMessageInfo(text('A', NOW))] })
		const compressed = compressGroupHistory(raw)
		expect(compressed[0]).toBe(0x78)
		expect(Buffer.from(inflateSync(compressed))).toEqual(Buffer.from(raw))
	})

	it('skips unknown fields when decoding', () => {
		const raw = Buffer.concat([
			Buffer.from([0x30, 0x01]), // field 6 varint
			Buffer.from(encodeGroupHistory({ messages: [{ key: { id: 'A' } }] }))
		])
		expect(decodeGroupHistory(raw).messages.map(m => m.key?.id)).toEqual(['A'])
	})
})

describe('selectGroupHistoryMessages', () => {
	it('keeps shareable messages of the group from the last 30 days, newest first, at most 100', () => {
		const messages = [
			text('old', NOW - 31 * DAY),
			text('a', NOW - 100),
			text('b', NOW - 50),
			text('other-chat', NOW, { key: { remoteJid: '1@g.us', id: 'x', fromMe: false, participant: '1@lid' } }),
			text('reaction', NOW, { message: { reactionMessage: { text: 'x' } } }),
			text('failed', NOW, { status: proto.WebMessageInfo.Status.ERROR }),
			text('pending', NOW, {
				key: { remoteJid: GROUP, id: 'pending', fromMe: true },
				status: proto.WebMessageInfo.Status.PENDING
			}),
			text('expired', NOW - 2 * DAY, { ephemeralStartTimestamp: NOW - 2 * DAY, ephemeralDuration: DAY })
		]
		expect(selectGroupHistoryMessages(GROUP, messages, { now: NOW }).map(m => m.key.id)).toEqual(['pending', 'b', 'a'])
		const many = Array.from({ length: 150 }, (_, i) => text(`m${i}`, NOW - i))
		const selected = selectGroupHistoryMessages(GROUP, many, { now: NOW })
		expect(selected).toHaveLength(100)
		expect(selected[0]!.key.id).toBe('m0')
		expect(selectGroupHistoryMessages(GROUP, many, { now: NOW, limit: 1000 })).toHaveLength(100)
		expect(selectGroupHistoryMessages(GROUP, many, { now: NOW, limit: 10 })).toHaveLength(10)
	})

	it('never shares view-once media, even inside an ephemeral wrapper', () => {
		const image = { imageMessage: { mimetype: 'image/jpeg' } }
		const messages = [
			text('V1', NOW - 100, { message: { viewOnceMessage: { message: image } } }),
			text('V2', NOW - 100, { message: { ephemeralMessage: { message: { viewOnceMessageV2: { message: image } } } } }),
			text('V3', NOW - 100, { message: { imageMessage: { mimetype: 'image/jpeg', viewOnce: true } } }),
			text('IMG', NOW - 100, { message: image })
		]
		expect(selectGroupHistoryMessages(GROUP, messages, { now: NOW }).map(m => m.key.id)).toEqual(['IMG'])
	})

	it('never shares group statuses', () => {
		const messages = [
			text('STATUS', NOW - 100, { message: { groupStatusMessageV2: { message: { conversation: 'post' } } } }),
			text('ADDON', NOW - 100, { isGroupStatus: true }),
			text('KEPT', NOW - 100)
		]
		expect(selectGroupHistoryMessages(GROUP, messages, { now: NOW }).map(m => m.key.id)).toEqual(['KEPT'])
	})

	it('reads the disappearing timer from the content when the message info has none', () => {
		const ephemeral = (id: string, t: number): WAMessage =>
			text(id, t, { message: { extendedTextMessage: { text: id, contextInfo: { expiration: DAY } } } })
		const messages = [ephemeral('expired', NOW - 2 * DAY), ephemeral('fresh', NOW - 100)]
		expect(selectGroupHistoryMessages(GROUP, messages, { now: NOW }).map(m => m.key.id)).toEqual(['fresh'])
	})
})

describe('toGroupHistoryWebMessageInfo', () => {
	it('drops receipts and other local state', () => {
		const info = toGroupHistoryWebMessageInfo(
			text('A', NOW, {
				userReceipt: [{ userJid: '2@lid', readTimestamp: NOW }],
				status: proto.WebMessageInfo.Status.READ,
				starred: true,
				reactions: [{ key: { id: 'r' }, text: 'x' }]
			})
		)
		expect(info.userReceipt).toBeUndefined()
		expect(info.starred).toBeUndefined()
		expect(info.status).toBe(proto.WebMessageInfo.Status.PENDING)
		expect(info.participant).toBe('111@lid')
		expect(info.reactions).toHaveLength(1)
	})
})

describe('validateMessageHistoryBundle', () => {
	const valid: proto.Message.IMessageHistoryBundle = {
		mimetype: GROUP_HISTORY_MIMETYPE,
		fileSha256: Buffer.alloc(32),
		fileEncSha256: Buffer.alloc(32),
		mediaKey: Buffer.alloc(32),
		messageHistoryMetadata: { historyReceivers: ['2@lid'], oldestMessageTimestampInWindow: 1, messageCount: 1 }
	}

	it('accepts a well formed bundle', () => {
		expect(() => validateMessageHistoryBundle(valid)).not.toThrow()
	})

	it.each([
		['mimetype', { mimetype: 'text/plain' }],
		['mediaKey', { mediaKey: Buffer.alloc(16) }],
		['historyReceivers', { messageHistoryMetadata: { oldestMessageTimestampInWindow: 1, messageCount: 1 } }],
		['messageCount', { messageHistoryMetadata: { historyReceivers: ['2@lid'], oldestMessageTimestampInWindow: 1 } }]
	])('rejects a bad %s', (_, patch) => {
		expect(() => validateMessageHistoryBundle({ ...valid, ...patch })).toThrow(/invalid message history/)
	})

	it('finds me in historyReceivers by user, ignoring the device', () => {
		expect(isGroupHistoryReceiver(valid.messageHistoryMetadata, ['1:3@s.whatsapp.net', '2:5@lid'])).toBe(true)
		expect(isGroupHistoryReceiver(valid.messageHistoryMetadata, ['1:3@s.whatsapp.net'])).toBe(false)

		// the same digits as a phone number and as a LID are two different people
		const receivers = (...historyReceivers: string[]) => ({ historyReceivers })
		expect(isGroupHistoryReceiver(receivers('2@lid'), ['2@s.whatsapp.net'])).toBe(false)
		expect(isGroupHistoryReceiver(receivers('2@s.whatsapp.net'), ['2@lid', '2@g.us'])).toBe(false)
		expect(isGroupHistoryReceiver(receivers('2@c.us'), ['2:4@s.whatsapp.net'])).toBe(true)
		expect(isGroupHistoryReceiver(receivers('2@s.whatsapp.net'), ['2:99@hosted'])).toBe(true)
		expect(isGroupHistoryReceiver(receivers('2@lid'), ['2:99@hosted.lid'])).toBe(true)
	})
})

describe('processGroupHistoryBundle', () => {
	const bundleMessage = { key: { remoteJid: GROUP, fromMe: false, id: 'BUNDLE', participant: '555@lid' } }

	it('rewrites keys relative to the bundle and marks each message', () => {
		const result = processGroupHistoryBundle(
			bundleMessage,
			{
				messages: [
					{ key: { remoteJid: GROUP, fromMe: true, id: 'S' }, messageTimestamp: NOW, message: { conversation: 's' } },
					{
						key: { remoteJid: 'evil@g.us', fromMe: false, id: 'O', participant: '777@lid' },
						messageTimestamp: NOW,
						message: { conversation: 'o' }
					},
					{
						key: { remoteJid: GROUP, fromMe: false, id: 'M', participant: '2@lid' },
						messageTimestamp: NOW,
						message: { conversation: 'm' }
					}
				]
			},
			{ meId: '1:3@s.whatsapp.net', meLid: '2:3@lid', now: NOW }
		)
		expect(result.map(m => m.key)).toEqual([
			{ remoteJid: GROUP, fromMe: false, id: 'S', participant: '555@lid' },
			{ remoteJid: GROUP, fromMe: false, id: 'O', participant: '777@lid' },
			{ remoteJid: GROUP, fromMe: true, id: 'M', participant: '2@lid' }
		])
		expect(result[0]!.groupHistoryIndividualMessageInfo).toEqual({
			bundleMessageKey: { remoteJid: GROUP, fromMe: false, id: 'BUNDLE', participant: '555@lid' },
			editedAfterReceivedAsHistory: false
		})
	})

	it('drops expired disappearing messages and messages older than the receiver window', () => {
		const result = processGroupHistoryBundle(
			bundleMessage,
			{
				messages: [
					{ key: { fromMe: true, id: 'expired' }, messageTimestamp: NOW - 2 * DAY, ephemeralDuration: DAY },
					{ key: { fromMe: true, id: 'ancient' }, messageTimestamp: NOW - 91 * DAY },
					{ key: { fromMe: true, id: 'ok' }, messageTimestamp: NOW - DAY }
				],
				outOfWindowPinnedMessages: [{ key: { fromMe: true, id: 'pinned' }, messageTimestamp: NOW - 200 * DAY }]
			},
			{ meId: '1@s.whatsapp.net', now: NOW }
		)
		expect(result.map(m => m.key.id)).toEqual(['ok', 'pinned'])
	})

	it('drops a message whose content timer has expired', () => {
		const result = processGroupHistoryBundle(
			bundleMessage,
			{
				messages: [
					{
						key: { fromMe: true, id: 'expired' },
						messageTimestamp: NOW - 2 * DAY,
						message: { extendedTextMessage: { text: 'x', contextInfo: { expiration: DAY } } }
					},
					{ key: { fromMe: true, id: 'ok' }, messageTimestamp: NOW - DAY }
				]
			},
			{ meId: '1@s.whatsapp.net', now: NOW }
		)
		expect(result.map(m => m.key.id)).toEqual(['ok'])
	})

	it('drops age-checked records without a timestamp, but keeps pins and the theme', () => {
		const result = processGroupHistoryBundle(
			bundleMessage,
			{
				messages: [
					{ key: { fromMe: true, id: 'no-time' } },
					{ key: { fromMe: true, id: 'ok' }, messageTimestamp: NOW }
				],
				outOfWindowPinnedMessages: [{ key: { fromMe: true, id: 'pin' } }],
				themeMessage: { key: { fromMe: true, id: 'theme' } }
			},
			{ meId: '1@s.whatsapp.net', now: NOW }
		)
		expect(result.map(m => m.key.id).sort()).toEqual(['ok', 'pin', 'theme'])
	})

	it('rewrites embedded vote, reaction, event response and pin keys for me', () => {
		const [poll] = processGroupHistoryBundle(
			bundleMessage,
			{
				messages: [
					{
						key: { remoteJid: GROUP, fromMe: true, id: 'POLL' },
						messageTimestamp: NOW,
						message: { pollCreationMessage: { name: 'q', options: [{ optionName: 'a' }] } },
						pollUpdates: [
							{ pollUpdateMessageKey: { remoteJid: GROUP, fromMe: true, id: 'V1' } },
							{ pollUpdateMessageKey: { remoteJid: GROUP, fromMe: false, id: 'V2', participant: '2@lid' } },
							{ pollUpdateMessageKey: { remoteJid: GROUP, fromMe: false, id: 'V3', participant: '9@lid' } }
						],
						reactions: [{ key: { remoteJid: GROUP, fromMe: true, id: 'R1' }, text: 'x' }],
						eventResponses: [{ eventResponseMessageKey: { remoteJid: GROUP, fromMe: true, id: 'E1' } }],
						pinInChat: { key: { remoteJid: GROUP, fromMe: false, id: 'P1', participant: '2@lid' } }
					}
				]
			},
			{ meId: '1:3@s.whatsapp.net', meLid: '2:3@lid', now: NOW }
		)
		expect(poll!.pollUpdates!.map(u => u.pollUpdateMessageKey)).toEqual([
			{ remoteJid: GROUP, fromMe: false, id: 'V1', participant: '555@lid' },
			{ remoteJid: GROUP, fromMe: true, id: 'V2', participant: '2@lid' },
			{ remoteJid: GROUP, fromMe: false, id: 'V3', participant: '9@lid' }
		])
		expect(poll!.reactions![0]!.key).toEqual({ remoteJid: GROUP, fromMe: false, id: 'R1', participant: '555@lid' })
		expect(poll!.eventResponses![0]!.eventResponseMessageKey).toEqual({
			remoteJid: GROUP,
			fromMe: false,
			id: 'E1',
			participant: '555@lid'
		})
		expect(poll!.pinInChat!.key).toEqual({ remoteJid: GROUP, fromMe: true, id: 'P1', participant: '2@lid' })
	})

	it('rewrites the target keys of votes and event responses in the content', () => {
		const [vote, response] = processGroupHistoryBundle(
			bundleMessage,
			{
				messages: [
					{
						key: { remoteJid: GROUP, fromMe: false, id: 'VOTE', participant: '9@lid' },
						messageTimestamp: NOW,
						message: { pollUpdateMessage: { pollCreationMessageKey: { remoteJid: GROUP, fromMe: true, id: 'POLL' } } }
					},
					{
						key: { remoteJid: GROUP, fromMe: false, id: 'RESP', participant: '9@lid' },
						messageTimestamp: NOW - 1,
						message: {
							encEventResponseMessage: {
								eventCreationMessageKey: { remoteJid: GROUP, fromMe: false, id: 'EVENT', participant: '2@lid' }
							}
						}
					}
				]
			},
			{ meId: '1:3@s.whatsapp.net', meLid: '2:3@lid', now: NOW }
		)
		expect(vote!.message?.pollUpdateMessage?.pollCreationMessageKey).toEqual({
			remoteJid: GROUP,
			fromMe: false,
			id: 'POLL',
			participant: '555@lid'
		})
		expect(response!.message?.encEventResponseMessage?.eventCreationMessageKey).toEqual({
			remoteJid: GROUP,
			fromMe: true,
			id: 'EVENT',
			participant: '2@lid'
		})
	})
})

describe('group history size limits', () => {
	it('refuses a bundle with too many records', () => {
		const tiny = { key: { id: 'x' } }
		const encoded = encodeGroupHistory({ messages: Array.from({ length: GROUP_HISTORY_MAX_RECORDS + 1 }, () => tiny) })
		expect(() => decodeGroupHistory(encoded)).toThrow('too many records')
	})

	it('refuses a bundle that inflates beyond the limit', () => {
		const bomb = compressGroupHistory(Buffer.alloc(1024 * 1024))
		expect(() => decompressGroupHistory(bomb, 1024)).toThrow('inflates beyond the size limit')
		expect(decompressGroupHistory(bomb)).toHaveLength(1024 * 1024)
	})
})

describe('downloadGroupHistoryBundle', () => {
	it('downloads, decrypts with the group-history keys, inflates and decodes', async () => {
		const plain = compressGroupHistory(encodeGroupHistory({ messages: [toGroupHistoryWebMessageInfo(text('A', NOW))] }))
		const { encFilePath, mediaKey, fileSha256, fileEncSha256 } = await encryptedStream(plain, 'group-history')
		const body = await fs.readFile(encFilePath)
		await fs.unlink(encFilePath)
		const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(new Uint8Array(body)))
		try {
			const history = await downloadGroupHistoryBundle({
				mimetype: GROUP_HISTORY_MIMETYPE,
				directPath: '/v/t62.1-24/1_2_n.enc?ccb=11-4',
				mediaKey,
				fileSha256,
				fileEncSha256,
				messageHistoryMetadata: { historyReceivers: ['2@lid'], oldestMessageTimestampInWindow: NOW, messageCount: 1 }
			})
			expect(history.messages.map(m => m.message?.conversation)).toEqual(['msg A'])
			expect(String(fetchSpy.mock.calls[0]?.[0])).toBe('https://mmg.whatsapp.net/v/t62.1-24/1_2_n.enc?ccb=11-4')
		} finally {
			fetchSpy.mockRestore()
		}
	})
})

describe('group history reporting tokens', () => {
	it('derives one token per bundled message from the bundle secret, as WAWebGroupHistoryReportingTokenGenerator', () => {
		const secret = Buffer.alloc(32, 7)
		const encoded = encodeGroupHistory({
			messages: [toGroupHistoryWebMessageInfo(text('A', NOW))],
			outOfWindowPinnedMessages: [{ key: { remoteJid: GROUP, id: 'NOCONTENT', fromMe: true } }]
		})
		const tokens = generateGroupHistoryReportingTokens(encoded, secret, '999@lid', GROUP)
		expect(tokens.map(t => t.stanzaId)).toEqual(['A', 'NOCONTENT'])
		expect(tokens[1]!.reportingToken).toBeUndefined()

		const key = Buffer.from(
			hkdfSync('sha256', secret, Buffer.alloc(0), Buffer.from(`A999@lid${GROUP}Report Token`), 32)
		)
		expect(getReportingTokenContent(proto.Message.encode({}).finish())).toBeNull()
		const content = getReportingTokenContent(proto.Message.encode({ conversation: 'msg A' }).finish())!
		const expected = createHmac('sha256', key).update(content).digest().subarray(0, 16)
		expect(Buffer.from(tokens[0]!.reportingToken!)).toEqual(expected)
		expect(tokens[0]!.version).toBe(2)

		const node = buildGroupHistoryReportingNode(tokens)!
		expect(node.tag).toBe('reporting')
		const children = node.content as { tag: string; attrs: Record<string, string>; content?: unknown }[]
		expect(children.map(c => [c.tag, c.attrs.id, !!c.content])).toEqual([
			['message', 'A', true],
			['message', 'NOCONTENT', false]
		])
	})
})

describe('out-of-window pins, comments and theme', () => {
	it('picks the latest pin when it is older than the window, not media and not already shared', () => {
		const oldText = text('PIN', NOW - 60 * DAY)
		const oldImage = text('IMG', NOW - 60 * DAY, { message: { imageMessage: { mimetype: 'image/jpeg' } } })
		const recent = text('RECENT', NOW - DAY)
		expect(selectOutOfWindowPinnedMessages(GROUP, [oldText], [recent], { now: NOW }).map(m => m.key.id)).toEqual([
			'PIN'
		])
		expect(selectOutOfWindowPinnedMessages(GROUP, [oldImage], [recent], { now: NOW })).toEqual([])
		expect(selectOutOfWindowPinnedMessages(GROUP, [recent], [recent], { now: NOW })).toEqual([])
		// only the most recent pin is considered (pinned_messages_m2_pin_max = 1)
		expect(selectOutOfWindowPinnedMessages(GROUP, [oldImage, oldText], [], { now: NOW })).toEqual([])
	})

	it('keeps a pin whose ID matches an in-window message by another author', () => {
		const pin = text('SAME', NOW - 60 * DAY, {
			key: { remoteJid: GROUP, fromMe: false, id: 'SAME', participant: '2@lid' }
		})
		const recent = text('SAME', NOW - DAY)
		expect(selectOutOfWindowPinnedMessages(GROUP, [pin], [recent], { now: NOW })).toHaveLength(1)
	})

	it('skips a pin whose disappearing timer has run out', () => {
		const expired = text('PIN', NOW - 60 * DAY, { ephemeralDuration: 7 * DAY })
		expect(selectOutOfWindowPinnedMessages(GROUP, [expired], [], { now: NOW })).toEqual([])
		const kept = text('PIN', NOW - 60 * DAY, { ephemeralDuration: 7 * DAY, keepInChat: { keepType: 1 } })
		expect(selectOutOfWindowPinnedMessages(GROUP, [kept], [], { now: NOW })).toHaveLength(1)
		const undone = text('PIN', NOW - 60 * DAY, {
			ephemeralDuration: 7 * DAY,
			keepInChat: { keepType: proto.KeepType.UNDO_KEEP_FOR_ALL }
		})
		expect(selectOutOfWindowPinnedMessages(GROUP, [undone], [], { now: NOW })).toEqual([])
	})

	it('resolves an ID-only comment parent to the bundled message and returns everything newest first', () => {
		const result = processGroupHistoryBundle(
			{ key: { remoteJid: GROUP, fromMe: false, id: 'BUNDLE', participant: '555@lid' } },
			{
				messages: [
					{ key: { fromMe: false, id: 'M', participant: '666@lid' }, messageTimestamp: NOW - 100 },
					{ key: { fromMe: false, id: 'N', participant: '666@lid' }, messageTimestamp: NOW - 10 }
				],
				commentMessages: [
					{
						key: { fromMe: false, id: 'C', participant: '777@lid' },
						messageTimestamp: NOW - 50,
						commentMetadata: { commentParentKey: { id: 'M' } }
					}
				]
			},
			{ meId: '1@s.whatsapp.net', now: NOW }
		)
		expect(result.map(m => m.key.id)).toEqual(['N', 'C', 'M'])
		expect(result[1]!.commentMetadata?.commentParentKey).toEqual({
			remoteJid: GROUP,
			fromMe: false,
			id: 'M',
			participant: '666@lid'
		})
	})

	it('imports comments and the theme message with the bundled messages', () => {
		const result = processGroupHistoryBundle(
			{ key: { remoteJid: GROUP, fromMe: false, id: 'BUNDLE', participant: '555@lid' } },
			{
				messages: [{ key: { fromMe: true, id: 'M' }, messageTimestamp: NOW }],
				commentMessages: [
					{
						key: { fromMe: false, id: 'C', participant: '777@lid' },
						messageTimestamp: NOW,
						commentMetadata: { commentParentKey: { fromMe: true, id: 'M' } }
					}
				],
				themeMessage: { key: { fromMe: true, id: 'T' }, messageTimestamp: NOW - 365 * DAY }
			},
			{ meId: '1@s.whatsapp.net', now: NOW }
		)
		expect(result.map(m => m.key.id)).toEqual(['M', 'C', 'T'])
		// M was sent by the bundle sender, so the comment's parent key is rewritten like the parent's own key
		expect(result[1]!.commentMetadata?.commentParentKey).toEqual({
			remoteJid: GROUP,
			fromMe: false,
			id: 'M',
			participant: '555@lid'
		})
	})
})

describe('poll add-option lists', () => {
	const pollAddOption = {
		pollCreationMessageKey: { remoteJid: GROUP, fromMe: true, id: 'POLL' },
		addOption: { optionName: 'Friday', optionHash: 'abc', optionDatetime: 1_800_000_000_000 },
		metadata: { pollNameHash: Buffer.from([1, 2, 3]), lastEditStanzaId: 'E1' }
	}

	it('codes PollAddOptionMessage by hand (Message field 121)', () => {
		expect(decodePollAddOptionMessage(encodePollAddOptionMessage(pollAddOption))).toEqual({
			...pollAddOption,
			pollCreationMessageKey: expect.objectContaining(pollAddOption.pollCreationMessageKey),
			metadata: { pollNameHash: Buffer.from([1, 2, 3]), lastEditStanzaId: 'E1' }
		})
	})

	it('round trips a poll add-option list and imports it with the parent key rewritten', () => {
		const poll = text('POLL', NOW, {
			key: { remoteJid: GROUP, fromMe: true, id: 'POLL' },
			message: { pollCreationMessage: { name: 'q', options: [{ optionName: 'a' }] } }
		})
		const option: WAMessage = {
			key: { remoteJid: GROUP, fromMe: false, id: 'OPT', participant: '777@lid' },
			messageTimestamp: NOW,
			message: {
				messageContextInfo: {
					messageAssociation: {
						associationType: 20 as proto.MessageAssociation.AssociationType,
						parentMessageKey: { remoteJid: GROUP, fromMe: true, id: 'POLL' }
					}
				}
			},
			pollAddOption
		}
		const lists = buildPollAddOptionLists(
			[poll],
			[
				option,
				{
					...option,
					key: { ...option.key, id: 'ORPHAN' },
					message: {
						messageContextInfo: {
							messageAssociation: {
								associationType: 20 as proto.MessageAssociation.AssociationType,
								parentMessageKey: { id: 'OTHER' }
							}
						}
					}
				}
			]
		)
		expect(lists).toHaveLength(1)
		const encoded = Buffer.from(
			encodeGroupHistory({ messages: [toGroupHistoryWebMessageInfo(poll)], uncountedAssociatedMessageLists: lists })
		)
		// Message field 121 as a length-delimited key: (121 << 3) | 2 = 970 = 0xca 0x07
		expect(encoded.includes(Buffer.from([0xca, 0x07]))).toBe(true)

		const decoded = decodeGroupHistory(encoded)
		expect(Number(decoded.uncountedAssociatedMessageLists![0]!.associationType)).toBe(20)
		expect(decoded.uncountedAssociatedMessageLists![0]!.messages[0]!.pollAddOption?.addOption?.optionName).toBe(
			'Friday'
		)

		const imported = processGroupHistoryBundle(
			{ key: { remoteJid: GROUP, fromMe: false, id: 'BUNDLE', participant: '555@lid' } },
			decoded,
			{ meId: '1@s.whatsapp.net', now: NOW }
		)
		const added = imported.find(m => m.key.id === 'OPT')!
		expect(added.pollAddOption?.addOption?.optionName).toBe('Friday')
		expect(added.message?.messageContextInfo?.messageAssociation?.parentMessageKey).toEqual({
			remoteJid: GROUP,
			fromMe: false,
			id: 'POLL',
			participant: '555@lid'
		})
		expect(added.pollAddOption?.pollCreationMessageKey).toEqual({
			remoteJid: GROUP,
			fromMe: false,
			id: 'POLL',
			participant: '555@lid'
		})

		const tokens = generateGroupHistoryReportingTokens(encoded, Buffer.alloc(32), '999@lid', GROUP)
		expect(tokens.map(t => t.stanzaId)).toEqual(['POLL', 'OPT'])
	})

	it('puts options in the list of the poll with the same group, ID and author', () => {
		const pollA = text('POLL', NOW, {
			key: { remoteJid: GROUP, fromMe: false, id: 'POLL', participant: '1@lid' },
			message: { pollCreationMessage: { name: 'q', options: [{ optionName: 'a' }] } }
		})
		const pollB = text('POLL', NOW, {
			key: { remoteJid: GROUP, fromMe: false, id: 'POLL', participant: '2@lid' },
			message: { pollCreationMessage: { name: 'q', options: [{ optionName: 'a' }] } }
		})
		const option = (id: string, remoteJid: string, participant: string): WAMessage => ({
			key: { remoteJid, fromMe: false, id, participant: '777@lid' },
			messageTimestamp: NOW,
			message: {
				messageContextInfo: {
					messageAssociation: {
						associationType: 20 as proto.MessageAssociation.AssociationType,
						parentMessageKey: { remoteJid, fromMe: false, id: 'POLL', participant }
					}
				}
			},
			pollAddOption
		})
		const lists = buildPollAddOptionLists(
			[pollA, pollB],
			[option('A1', GROUP, '1@lid'), option('B1', GROUP, '2@lid'), option('X1', '999@g.us', '1@lid')]
		)
		expect(lists.map(list => [list.parentMessage?.participant, list.messages.map(m => m.key?.id)])).toEqual([
			['1@lid', ['A1']],
			['2@lid', ['B1']]
		])
	})

	it('needs a shared poll creation whose author matches the parent key', () => {
		const poll = text('POLL', NOW, {
			key: { remoteJid: GROUP, fromMe: false, id: 'POLL', participant: '1@lid' },
			message: { pollCreationMessage: { name: 'q', options: [{ optionName: 'a' }] } }
		})
		const plain = text('TEXT', NOW)
		const option = (id: string, parentMessageKey: proto.IMessageKey): WAMessage => ({
			key: { remoteJid: GROUP, fromMe: false, id, participant: '777@lid' },
			messageTimestamp: NOW,
			message: {
				messageContextInfo: {
					messageAssociation: { associationType: 20 as proto.MessageAssociation.AssociationType, parentMessageKey }
				}
			},
			pollAddOption
		})
		const lists = buildPollAddOptionLists(
			[poll, plain],
			[
				option('OK', { id: 'POLL' }),
				option('WRONG_AUTHOR', { id: 'POLL', fromMe: false, participant: '2@lid' }),
				option('NOT_A_POLL', { id: 'TEXT' })
			]
		)
		expect(lists.flatMap(list => list.messages.map(m => m.key?.id))).toEqual(['OK'])
		// an ID-only parent is written as the resolved poll's key
		expect(lists[0]!.parentMessage).toEqual({ remoteJid: GROUP, fromMe: false, id: 'POLL', participant: '1@lid' })
	})

	it('decodes a poll add-option in every bundle section', () => {
		const record = (id: string) => ({ ...toGroupHistoryWebMessageInfo(text(id, NOW)), pollAddOption })
		const decoded = decodeGroupHistory(
			encodeGroupHistory({
				messages: [record('A')],
				commentMessages: [record('C')],
				outOfWindowPinnedMessages: [record('P')],
				themeMessage: record('T')
			})
		)
		for (const msg of [
			decoded.messages[0],
			decoded.commentMessages![0],
			decoded.outOfWindowPinnedMessages![0],
			decoded.themeMessage
		]) {
			expect((msg as GroupHistoryMessage | undefined)?.pollAddOption?.addOption?.optionName).toBe('Friday')
		}
	})

	it('leaves out an option whose disappearing timer has run out', () => {
		const poll = text('POLL', NOW, {
			key: { remoteJid: GROUP, fromMe: true, id: 'POLL' },
			message: { pollCreationMessage: { name: 'q', options: [{ optionName: 'a' }] } }
		})
		const option: WAMessage = {
			key: { remoteJid: GROUP, fromMe: false, id: 'OPT', participant: '777@lid' },
			messageTimestamp: NOW - 2 * DAY,
			ephemeralDuration: DAY,
			message: {
				messageContextInfo: {
					messageAssociation: {
						associationType: 20 as proto.MessageAssociation.AssociationType,
						parentMessageKey: { id: 'POLL' }
					}
				}
			},
			pollAddOption
		}
		expect(buildPollAddOptionLists([poll], [option], NOW)).toEqual([])
		expect(buildPollAddOptionLists([poll], [{ ...option, ephemeralDuration: undefined }], NOW)).toHaveLength(1)
	})

	it('resolves an ID-only poll key from the list parent on import', () => {
		const imported = processGroupHistoryBundle(
			{ key: { remoteJid: GROUP, fromMe: false, id: 'BUNDLE', participant: '555@lid' } },
			{
				messages: [],
				uncountedAssociatedMessageLists: [
					{
						associationType: 20 as proto.MessageAssociation.AssociationType,
						parentMessage: { remoteJid: GROUP, fromMe: false, id: 'POLL', participant: '888@lid' },
						messages: [
							{
								key: { fromMe: false, id: 'OPT', participant: '777@lid' },
								messageTimestamp: NOW,
								pollAddOption: { ...pollAddOption, pollCreationMessageKey: { id: 'POLL' } }
							}
						]
					}
				]
			},
			{ meId: '1@s.whatsapp.net', now: NOW }
		)
		expect(imported[0]!.pollAddOption?.pollCreationMessageKey).toEqual({
			remoteJid: GROUP,
			fromMe: false,
			id: 'POLL',
			participant: '888@lid'
		})
	})

	it('ignores lists of other association types on import', () => {
		const imported = processGroupHistoryBundle(
			{ key: { remoteJid: GROUP, fromMe: false, id: 'BUNDLE', participant: '555@lid' } },
			{
				messages: [],
				uncountedAssociatedMessageLists: [
					{
						messages: [{ key: { fromMe: true, id: 'X' }, messageTimestamp: NOW }],
						associationType: proto.MessageAssociation.AssociationType.MEDIA_ALBUM
					}
				]
			},
			{ meId: '1@s.whatsapp.net', now: NOW }
		)
		expect(imported).toEqual([])
	})
})
