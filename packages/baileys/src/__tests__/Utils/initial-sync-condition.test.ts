import type { proto } from 'protococktail'
import type { BufferedEventData, ChatUpdate, CoreEventSink } from '../../Types'
import { processSyncAction } from '../../Utils/chat-utils'

const JID = '15555550101@s.whatsapp.net'
const me = { id: '15555550100@s.whatsapp.net' }

const updateFor = (type: string, value: proto.ISyncActionValue, isInitialSync = true) => {
	const updates: ChatUpdate[] = []
	const ev = { emit: (_: string, data: ChatUpdate[]) => updates.push(...data) } as unknown as CoreEventSink
	const options = isInitialSync ? { accountSettings: { unarchiveChats: true } } : undefined
	processSyncAction({ syncAction: { value }, index: [type, JID] }, ev, me, options)
	return updates[0]!
}

const dataWith = (list: 'history' | 'upserts', lastMessageRecvTimestamp?: number) => {
	const chats = { [JID]: { id: JID, lastMessageRecvTimestamp } }
	return {
		historySets: { chats: list === 'history' ? chats : {} },
		chatUpserts: list === 'upserts' ? chats : {}
	} as unknown as BufferedEventData
}

describe('chat updates of the first sync', () => {
	const none = { historySets: { chats: {} }, chatUpserts: {} } as unknown as BufferedEventData
	const range = { lastMessageTimestamp: 100 }

	it.each<[string, proto.ISyncActionValue]>([
		['archive', { archiveChatAction: { archived: true, messageRange: range } }],
		['archive', { archiveChatAction: { archived: true, messageRange: { lastSystemMessageTimestamp: 100 } } }],
		['markChatAsRead', { markChatAsReadAction: { read: false, messageRange: range } }]
	])('compares the time of a change with the last message of the chat (%s)', (type, value) => {
		const { conditional } = updateFor(type, value)
		expect(conditional!(none)).toBeUndefined()
		for (const list of ['history', 'upserts'] as const) {
			expect(conditional!(dataWith(list, 101))).toBe(false)
			expect(conditional!(dataWith(list, 100))).toBe(true)
			expect(conditional!(dataWith(list, 99))).toBe(true)
			expect(conditional!(dataWith(list))).toBe(true)
		}
	})

	it.each<[string, proto.ISyncActionValue]>([
		['mute', { muteAction: { muted: true, muteEndTimestamp: 5 } }],
		['pin_v1', { pinAction: { pinned: true }, timestamp: 5 }],
		['archive', { archiveChatAction: { archived: true } }]
	])('takes a change without a time for every chat (%s)', (type, value) => {
		const { conditional } = updateFor(type, value)
		expect(conditional!(none)).toBeUndefined()
		expect(conditional!(dataWith('history', 101))).toBe(true)
	})

	it('takes a change with an empty range only for a chat without a time', () => {
		const { conditional } = updateFor('archive', { archiveChatAction: { archived: true, messageRange: {} } })
		expect(conditional!(none)).toBeUndefined()
		for (const list of ['history', 'upserts'] as const) {
			expect(conditional!(dataWith(list, 1))).toBe(false)
			expect(conditional!(dataWith(list))).toBe(true)
		}
	})

	it('has no condition later', () => {
		expect(updateFor('archive', { archiveChatAction: { archived: true } }, false)).toEqual({
			id: JID,
			archived: true,
			conditional: undefined
		})
	})
})
