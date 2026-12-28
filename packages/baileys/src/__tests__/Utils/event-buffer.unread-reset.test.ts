import { type BaileysEventMap, type BufferedEventData } from '../../Types'
import { makeEventBuffer } from '../../Utils/event-buffer'
import type { ILogger } from '../../Utils/logger'

const GROUP = '120363000001@g.us'

const makeTestLogger = (): ILogger =>
	({
		level: 'silent',
		child: () => makeTestLogger(),
		trace: () => {},
		debug: () => {},
		info: () => {},
		warn: () => {},
		error: () => {},
		fatal: () => {}
	}) as unknown as ILogger

describe('buffered unread resets', () => {
	const collect = () => {
		const ev = makeEventBuffer(makeTestLogger())
		const received = {
			'chats.update': [] as BaileysEventMap['chats.update'],
			'chats.upsert': [] as BaileysEventMap['chats.upsert'],
			'messaging-history.set': [] as BaileysEventMap['messaging-history.set'][]
		}
		ev.on('chats.update', updates => received['chats.update'].push(...updates))
		ev.on('chats.upsert', chats => received['chats.upsert'].push(...chats))
		ev.on('messaging-history.set', history => received['messaging-history.set'].push(history))

		return { ev, received }
	}

	// an initial-sync read is queued until the chat arrives, then absorbed into it. It clears the
	// count the chat came with instead of adding zero to it.
	const pendingRead = (ev: ReturnType<typeof makeEventBuffer>) =>
		ev.emit('chats.update', [
			{
				id: GROUP,
				unreadCount: 0,
				conditional: (data: BufferedEventData) =>
					data.historySets.chats[GROUP] || data.chatUpserts[GROUP] ? true : undefined
			}
		])

	it('clears the unread count when the history of the chat absorbs the pending read', () => {
		const { ev, received } = collect()

		ev.buffer()
		pendingRead(ev)
		ev.emit('messaging-history.set', { chats: [{ id: GROUP, unreadCount: 5 }], contacts: [], messages: [] })
		ev.flush()

		expect(received['messaging-history.set'][0]!.chats).toEqual([{ id: GROUP, unreadCount: 0 }])
		expect(received['chats.update']).toEqual([])
	})

	it('clears the unread count when an upsert of the chat absorbs the pending read', () => {
		const { ev, received } = collect()

		ev.buffer()
		pendingRead(ev)
		ev.emit('chats.upsert', [{ id: GROUP, name: 'Group', unreadCount: 5 }])
		ev.flush()

		expect(received['chats.upsert']).toEqual([{ id: GROUP, name: 'Group', unreadCount: 0 }])
		expect(received['chats.update']).toEqual([])
	})
})
