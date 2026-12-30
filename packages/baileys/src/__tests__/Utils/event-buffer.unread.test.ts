import P from 'pino'
import { type BaileysEventMap, type WAMessage, type WAMessageKey, WAMessageStatus } from '../../Types'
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
		// apps can write all entries of an event at once, so a chat must not be in it twice
		expect(chats).toHaveLength(1)
		for (const { unreadCount } of chats) {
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
			ev.emit('chats.update', [{ id: CHAT, unreadCount: 1, conversationTimestamp: count, messages: [{ message }] }])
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

	it('is lowered once by two receipts for the same message', () => {
		const twice: Step[] = [{ receiptFor: 0 }, { receiptFor: 0 }]
		expect(run(['message', 'message', ...twice], true).updates).toEqual([1])
		expect(run(['read', 'message', 'message', ...twice], true).updates).toEqual([0, 1])
	})

	it('is lowered once by two receipts, also when the phone sent the message again between them', () => {
		const ev = makeEventBuffer(P({ level: 'silent' }))
		const updates: unknown[] = []
		ev.on('chats.update', chats => updates.push(...chats.map(({ unreadCount }) => unreadCount)))
		const upsert = (id: string, requestId?: string) =>
			ev.emit('messages.upsert', {
				messages: [{ key: keyOf(id), message: { conversation: id } }],
				type: 'notify',
				...(requestId ? { requestId } : {})
			})
		const receive = () => ev.emit('messages.update', [{ key: keyOf('M0'), update: { status: WAMessageStatus.READ } }])
		ev.buffer()
		for (const id of ['M0', 'M1']) {
			upsert(id)
			ev.emit('chats.update', [{ id: CHAT, unreadCount: 1 }])
		}

		receive()
		upsert('M0', 'request')
		receive()
		ev.flush()
		expect(updates).toEqual([1])
		ev.destroy()
	})

	it.each(['before', 'after'] as const)(
		'is lowered by the receipt for a revealed message only if its placeholder came after the read, here %s it',
		order => {
			const ev = makeEventBuffer(P({ level: 'silent' }))
			const updates: unknown[] = []
			ev.on('chats.update', chats => updates.push(...chats.map(({ unreadCount }) => unreadCount)))
			const upsert = (id: string, message: WAMessage['message']) =>
				ev.emit('messages.upsert', { messages: [{ key: keyOf(id), message, messageTimestamp: 1 }], type: 'notify' })
			const read = () => ev.emit('chats.update', [{ id: CHAT, unreadCount: 0 }])
			// as `processMessage` does
			const count = (id: string) =>
				ev.emit('chats.update', [{ id: CHAT, unreadCount: 1, messages: [{ message: { key: keyOf(id) } }] }])
			ev.buffer()
			if (order === 'after') read()
			upsert('scheduled', { conditionalRevealMessage: { encPayload: new Uint8Array(1) } })
			count('scheduled')
			if (order === 'before') read()
			upsert('other', { conversation: 'other' })
			count('other')
			upsert('scheduled', { conversation: 'revealed' })
			ev.emit('messages.update', [{ key: keyOf('scheduled'), update: { status: WAMessageStatus.READ } }])
			ev.flush()
			// one message is left either way: the other one
			expect(updates).toEqual([0, 1])
			ev.destroy()
		}
	)

	it('is not lowered by the receipt for a revealed message whose placeholder went out before', () => {
		const ev = makeEventBuffer(P({ level: 'silent' }))
		const updates: unknown[] = []
		ev.on('chats.update', chats => updates.push(...chats.map(({ unreadCount }) => unreadCount)))
		const upsert = (id: string, message: WAMessage['message']) =>
			ev.emit('messages.upsert', { messages: [{ key: keyOf(id), message, messageTimestamp: 1 }], type: 'notify' })
		// as `processMessage` does
		const count = (id: string) =>
			ev.emit('chats.update', [{ id: CHAT, unreadCount: 1, messages: [{ message: { key: keyOf(id) } }] }])
		ev.buffer()
		upsert('scheduled', { conditionalRevealMessage: { encPayload: new Uint8Array(1) } })
		count('scheduled')
		ev.flush()
		ev.buffer()
		ev.emit('chats.update', [{ id: CHAT, unreadCount: 0 }])
		upsert('other', { conversation: 'other' })
		count('other')
		upsert('scheduled', { conversation: 'revealed' })
		ev.emit('messages.update', [{ key: keyOf('scheduled'), update: { status: WAMessageStatus.READ } }])
		ev.flush()
		expect(updates).toEqual([1, 0, 1])
		ev.destroy()
	})

	describe('with a read and messages after it', () => {
		const OTHER = '456@s.whatsapp.net'
		const message = (id: string) => ({ key: keyOf(id), message: { conversation: id }, messageTimestamp: 1 })
		const fill = (ev: ReturnType<typeof makeEventBuffer>) => {
			ev.buffer()
			ev.emit('messages.upsert', { messages: [message('M1')], type: 'notify' })
			ev.emit('chats.update', [{ id: CHAT, unreadCount: 1, archived: true }])
			ev.emit('chats.update', [{ id: CHAT, unreadCount: 0 }])
			ev.emit('messages.upsert', { messages: [message('M2')], type: 'notify' })
			ev.emit('chats.update', [{ id: CHAT, unreadCount: 1, conversationTimestamp: 5 }])
			ev.emit('chats.update', [{ id: OTHER, unreadCount: 0 }])
		}

		const read = [{ id: CHAT, unreadCount: 0 }]
		const changes = [
			{ id: CHAT, unreadCount: 1, archived: true, conversationTimestamp: 5 },
			{ id: OTHER, unreadCount: 0 }
		]
		const messages = { messages: [message('M1'), message('M2')], type: 'notify' }

		it('goes to ev.process as an event with the read, then one with everything else', () => {
			const ev = makeEventBuffer(P({ level: 'silent' }))
			const events: Partial<BaileysEventMap>[] = []
			ev.process(event => void events.push(event))
			fill(ev)
			ev.flush()
			expect(events).toEqual([{ 'chats.update': read }, { 'chats.update': changes, 'messages.upsert': messages }])
		})

		it('goes to ev.on in the same order', () => {
			const ev = makeEventBuffer(P({ level: 'silent' }))
			const events: unknown[] = []
			ev.on('messages.upsert', upsert => events.push(upsert))
			ev.on('chats.update', chats => events.push(chats))
			fill(ev)
			ev.flush()
			expect(events).toEqual([read, changes, messages])
		})

		it('loses nothing when a listener of the read buffers and flushes', () => {
			const ev = makeEventBuffer(P({ level: 'silent' }))
			const events: unknown[] = []
			ev.on('messages.upsert', upsert => events.push(upsert))
			ev.on('chats.update', chats => {
				events.push(chats)
				if (events.length > 1) return
				ev.buffer()
				ev.emit('chats.update', [{ id: OTHER, unreadCount: 1 }])
				ev.flush()
			})
			fill(ev)
			ev.flush()
			expect(events).toEqual([read, [{ id: OTHER, unreadCount: 1 }], changes, messages])
		})

		it('starts anew with the next flush', () => {
			const ev = makeEventBuffer(P({ level: 'silent' }))
			const seen: BaileysEventMap['chats.update'][] = []
			fill(ev)
			ev.flush()
			ev.on('chats.update', chats => seen.push(chats))
			ev.buffer()
			ev.emit('chats.update', [{ id: CHAT, unreadCount: 1 }])
			ev.flush()
			expect(seen).toEqual([[{ id: CHAT, unreadCount: 1 }]])
		})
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

it.each(['before', 'after'])(
	'sends the rest of the buffer also when listeners fail on a read %s a new message, and reports the first error',
	order => {
		const ev = makeEventBuffer(P({ level: 'silent' }))
		const seen: string[] = []
		const error = new Error('first')
		ev.on('messaging-history.set', () => seen.push('history'))
		ev.on('chats.upsert', () => seen.push('new chat'))
		ev.on('messages.upsert', () => seen.push('message'))
		ev.on('chats.clear', () => seen.push('clear'))
		ev.on('chats.update', ([chat]) => {
			seen.push(`unread ${chat?.unreadCount}`)
			throw chat?.unreadCount === 0 ? error : new Error('second')
		})
		ev.buffer()
		ev.emit('messaging-history.set', { chats: [{ id: '1@s.whatsapp.net' }], contacts: [], messages: [] })
		ev.emit('chats.upsert', [{ id: '2@s.whatsapp.net' }])
		if (order === 'before') ev.emit('chats.update', [{ id: CHAT, unreadCount: 0 }])
		ev.emit('messages.upsert', { messages: [{ key: keyOf('M0'), message: { conversation: 'text' } }], type: 'notify' })
		ev.emit('chats.update', [{ id: CHAT, unreadCount: 1 }])
		if (order === 'after') ev.emit('chats.update', [{ id: CHAT, unreadCount: 0 }])
		ev.emit('chats.clear', { id: CHAT, keepStarred: false, messageRange: {} })
		expect(() => ev.flush()).toThrow(error)
		expect(seen).toEqual(
			order === 'before'
				? ['unread 0', 'history', 'new chat', 'unread 1', 'message', 'clear']
				: ['history', 'new chat', 'unread 0', 'message', 'clear']
		)
	}
)

it.each([false, true])('keeps the unread count sent with a history batch (the later message is read: %s)', isRead => {
	const ev = makeEventBuffer(P({ level: 'silent' }))
	const id = CHAT
	const message = (msgId: string) => ({ key: keyOf(msgId), message: { conversation: 'x' } })
	const count = (msgId: string) => {
		ev.emit('messages.upsert', { messages: [message(msgId)], type: 'notify' })
		ev.emit('chats.update', [{ id, unreadCount: 1, messages: [{ message: message(msgId) }] }])
	}

	let unread = 0
	ev.on('messaging-history.set', ({ chats }) => chats.forEach(chat => (unread = chat.unreadCount ?? 0)))
	ev.on('chats.update', updates => {
		for (const { unreadCount } of updates) {
			if (unreadCount === 0) unread = 0
			else unread += unreadCount ?? 0
		}
	})
	const history = { contacts: [], messages: [] }
	ev.buffer()
	ev.emit('chats.update', [{ id, unreadCount: 0 }])
	ev.emit('messaging-history.set', { ...history, chats: [{ id, unreadCount: 3 }], syncType: 3 })
	count('first')
	ev.emit('messaging-history.set', { ...history, chats: [], syncType: 6, peerDataRequestSessionId: 'r' })
	count('second')
	if (isRead) ev.emit('messages.update', [{ key: message('second').key, update: { status: WAMessageStatus.READ } }])
	ev.flush()
	ev.destroy()
	expect(unread).toBe(isRead ? 1 : 2)
})
