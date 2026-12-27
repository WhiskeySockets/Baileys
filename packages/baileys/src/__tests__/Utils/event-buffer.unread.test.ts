import P from 'pino'
import { type BaileysEventMap, type WAMessageKey, WAMessageStatus } from '../../Types'
import { makeEventBuffer } from '../../Utils/event-buffer'

const CHAT = '123@s.whatsapp.net'
const keyOf = (id: string): WAMessageKey => ({ remoteJid: CHAT, id, fromMe: false })

type Step = 'message' | 'read' | 'marked unread' | { receiptFor: number }

/** Lets the same things happen with and without a buffer. `appCount` is what an app has then that had 7 before, and adds what is above 0 */
const run = (steps: Step[], isBuffered: boolean) => {
	const ev = makeEventBuffer(P({ level: 'silent' }))
	const updates: (number | null | undefined)[] = []
	let appCount = 7
	ev.on('chats.update', chats => {
		for (const { id, unreadCount } of chats) {
			expect(id).toBe(CHAT)
			updates.push(unreadCount)
			if (typeof unreadCount !== 'number') continue
			appCount = unreadCount > 0 ? Math.max(appCount, 0) + unreadCount : unreadCount
		}
	})
	if (isBuffered) ev.buffer()
	let count = 0
	for (const step of steps) {
		if (step === 'message') {
			const id = `M${count++}`
			const message = { key: keyOf(id), message: { conversation: id }, messageTimestamp: count }
			ev.emit('messages.upsert', { messages: [message], type: 'notify' })
			ev.emit('chats.update', [{ id: CHAT, unreadCount: 1, conversationTimestamp: count }])
		} else if (typeof step === 'object') {
			const key = keyOf(`M${step.receiptFor}`)
			ev.emit('messages.update', [{ key, update: { status: WAMessageStatus.READ } }])
		} else {
			ev.emit('chats.update', [{ id: CHAT, unreadCount: step === 'read' ? 0 : -1 }])
		}
	}

	ev.flush()
	ev.destroy()
	return { updates, appCount }
}

describe('the unread count of a chat in one flush', () => {
	it.each<[string, Step[], number[], number]>([
		['messages', ['message', 'message', 'message'], [3], 10],
		['a read', ['read'], [0], 0],
		['a read after messages', ['message', 'message', 'message', 'read'], [0], 0],
		['messages after a read', ['read', 'message', 'message'], [0, 2], 2],
		['a read between messages', ['message', 'message', 'read', 'message'], [0, 1], 1],
		['the last of two reads', ['message', 'read', 'message', 'read', 'message', 'message'], [0, 2], 2],
		['marked unread', ['marked unread'], [-1], -1],
		['marked unread after messages', ['message', 'message', 'marked unread'], [-1], -1],
		['marked unread after a read', ['message', 'read', 'marked unread'], [-1], -1],
		['a read after marked unread', ['marked unread', 'read'], [0], 0],
		['messages after a read and marked unread', ['read', 'marked unread', 'message'], [0, 1], 1]
	])('is right for %s', (_name, steps, updates, count) => {
		const buffered = run(steps, true)
		expect(buffered.updates).toEqual(updates)
		expect(buffered.appCount).toBe(count)
		expect(run(steps, false).appCount).toBe(count)
	})

	it('is not lowered by a late receipt for a message from before the read', () => {
		const steps: Step[] = ['message', 'message', 'read', 'message', { receiptFor: 0 }, { receiptFor: 1 }]
		expect(run(steps, true).updates).toEqual([0, 1])
		expect(run([...steps, { receiptFor: 2 }], true).updates).toEqual([0])
	})

	it('is still lowered by receipts when the chat was not read', () => {
		expect(run(['message', 'message', { receiptFor: 0 }], true).updates).toEqual([1])
		expect(run(['message', { receiptFor: 0 }], true).updates).toEqual([undefined])
	})

	it('keeps the other changes of the chat with the last entry', () => {
		const ev = makeEventBuffer(P({ level: 'silent' }))
		const seen: BaileysEventMap['chats.update'][] = []
		ev.on('chats.update', chats => seen.push(chats))
		ev.buffer()
		ev.emit('chats.update', [{ id: CHAT, unreadCount: 2, archived: true }])
		ev.emit('chats.update', [{ id: CHAT, unreadCount: 0 }])
		ev.emit('chats.update', [{ id: CHAT, unreadCount: 1, conversationTimestamp: 5 }])
		ev.flush()
		expect(seen).toEqual([
			[
				{ id: CHAT, unreadCount: 0 },
				{ id: CHAT, unreadCount: 1, archived: true, conversationTimestamp: 5 }
			]
		])

		// the next flush starts anew
		ev.buffer()
		ev.emit('chats.update', [{ id: CHAT, unreadCount: 1 }])
		ev.flush()
		expect(seen[1]).toEqual([{ id: CHAT, unreadCount: 1 }])
	})

	it.each([
		['chats.upsert', 'before'],
		['chats.upsert', 'after'],
		['messaging-history.set', 'before'],
		['messaging-history.set', 'after']
	] as const)('counts from a read when %s brings the chat %s it', (event, order) => {
		const countAfter = (...unreadCounts: number[]) => {
			const ev = makeEventBuffer(P({ level: 'silent' }))
			const counts: unknown[] = []
			ev.on('chats.upsert', chats => counts.push(...chats.map(({ unreadCount }) => unreadCount)))
			ev.on('messaging-history.set', ({ chats }) => counts.push(...chats.map(({ unreadCount }) => unreadCount)))
			ev.on('chats.update', () => counts.push('update'))
			const bringChat = () => {
				const chats = [{ id: CHAT, unreadCount: 5 }]
				if (event === 'chats.upsert') ev.emit(event, chats)
				else ev.emit(event, { chats, contacts: [], messages: [] })
			}

			ev.buffer()
			if (order === 'before') bringChat()
			for (const unreadCount of unreadCounts) ev.emit('chats.update', [{ id: CHAT, unreadCount }])
			if (order === 'after') bringChat()
			ev.flush()
			return counts
		}

		expect(countAfter(1)).toEqual([6])
		expect(countAfter(0)).toEqual([0])
		expect(countAfter(1, 0, 1, 1)).toEqual([2])
	})

	it('starts anew for a chat that was deleted after the read', () => {
		const ev = makeEventBuffer(P({ level: 'silent' }))
		const counts: unknown[] = []
		ev.on('chats.update', chats => counts.push(...chats.map(({ unreadCount }) => unreadCount)))
		ev.buffer()
		ev.emit('chats.update', [{ id: CHAT, unreadCount: 0 }])
		ev.emit('chats.delete', [CHAT])
		ev.emit('chats.update', [{ id: CHAT, unreadCount: 1 }])
		ev.flush()
		expect(counts).toEqual([1])
	})
})
