import { proto } from 'protococktail'
import { chatModificationToAppPatch } from '../../Utils/chat-utils'

const CHAT_JID = '15555550101@s.whatsapp.net'

const lastMessages = [
	{
		key: { remoteJid: CHAT_JID, id: 'msg-1', fromMe: false },
		messageTimestamp: 1700000000
	}
]

describe('chatModificationToAppPatch', () => {
	describe('clear chat (#3164)', () => {
		it('deletes starred messages by default when keepStarred is omitted', () => {
			const patch = chatModificationToAppPatch({ clear: true, lastMessages }, CHAT_JID)
			expect(patch).toMatchObject({
				index: ['clearChat', CHAT_JID, '1', '0'],
				type: 'regular_high',
				apiVersion: 6,
				operation: proto.SyncdMutation.SyncdOperation.SET
			})
		})

		it('sets deleteStarred flag to 1 when keepStarred is false', () => {
			const patch = chatModificationToAppPatch({ clear: true, lastMessages, keepStarred: false }, CHAT_JID)
			expect(patch.index).toEqual(['clearChat', CHAT_JID, '1', '0'])
		})

		it('sets deleteStarred flag to 0 when keepStarred is true', () => {
			const patch = chatModificationToAppPatch({ clear: true, lastMessages, keepStarred: true }, CHAT_JID)
			expect(patch.index).toEqual(['clearChat', CHAT_JID, '0', '0'])
		})
	})

	describe('message range', () => {
		const messages = [1700000003, 1700000001, 1700000002].map((messageTimestamp, i) => ({
			key: { remoteJid: '123456789@g.us', id: `msg-${i}`, fromMe: false, participant: '200000000001:4@lid' },
			messageTimestamp
		}))

		it.each([
			['newest first', messages],
			['oldest first', [...messages].reverse()]
		])('has the last time and the time of each message, for messages given %s', (_, list) => {
			const { syncAction } = chatModificationToAppPatch({ archive: true, lastMessages: list }, '123456789@g.us')

			expect(syncAction.archiveChatAction?.messageRange).toEqual({
				lastMessageTimestamp: 1700000003,
				messages: list.map(({ key, messageTimestamp }) => ({
					key: { ...key, participant: '200000000001@lid' },
					timestamp: messageTimestamp
				}))
			})
			expect(list[0]!.key.participant).toBe('200000000001:4@lid')
		})
	})

	describe('star message', () => {
		it('targets regular_high collection matching WAWebStarMessageSync', () => {
			const patch = chatModificationToAppPatch(
				{ star: { messages: [{ id: 'msg-1', fromMe: true }], star: true } },
				CHAT_JID
			)
			expect(patch).toMatchObject({
				index: ['star', CHAT_JID, 'msg-1', '1', '0'],
				type: 'regular_high',
				apiVersion: 2,
				operation: proto.SyncdMutation.SyncdOperation.SET,
				syncAction: { starAction: { starred: true } }
			})
		})
	})

	describe('sender of a group message', () => {
		const GROUP = '123456789@g.us'
		const participant = '200000000001:4@lid'
		const lastPart = (jid: string, key: { fromMe: boolean; participant?: string }) =>
			[
				chatModificationToAppPatch({ star: { messages: [{ id: 'm', ...key }], star: true } }, jid),
				chatModificationToAppPatch({ deleteForMe: { key: { id: 'm', ...key }, deleteMedia: false, timestamp: 1 } }, jid)
			].map(patch => patch.index[4])

		it('is included for messages of others', () => {
			expect(lastPart(GROUP, { fromMe: false, participant })).toEqual(['200000000001@lid', '200000000001@lid'])
		})

		it('is left out for own messages, 1:1 chats and when unknown', () => {
			expect(lastPart(GROUP, { fromMe: true, participant })).toEqual(['0', '0'])
			expect(lastPart(CHAT_JID, { fromMe: false, participant })).toEqual(['0', '0'])
			expect(lastPart(GROUP, { fromMe: false })).toEqual(['0', '0'])
		})
	})
})
