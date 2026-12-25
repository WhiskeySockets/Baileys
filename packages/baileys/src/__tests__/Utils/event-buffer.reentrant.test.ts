import { type BaileysEventMap, type MessageUpsertType, type WAMessage, WAMessageStatus } from '../../Types'
import { makeEventBuffer } from '../../Utils/event-buffer'
import type { ILogger } from '../../Utils/logger'

const logger = {
	level: 'silent',
	child: () => logger,
	trace: () => {},
	debug: () => {},
	info: () => {},
	warn: () => {},
	error: () => {}
} as unknown as ILogger

const CHAT = '1@s.whatsapp.net'
const keyOf = (id: string) => ({ remoteJid: CHAT, id, fromMe: false })
const messageOf = (id: string, text = id): WAMessage => ({ key: keyOf(id), message: { conversation: text } })

/** A buffer that is on, and what its `messages.upsert` listeners got, as `type:texts`. */
const setup = () => {
	const ev = makeEventBuffer(logger)
	const received: string[] = []
	const upsert = (type: MessageUpsertType, ...ids: string[]) =>
		ev.emit('messages.upsert', { messages: ids.map(id => messageOf(id)), type })
	/** Runs `work` once, while the event with message `id` is sent. */
	const during = (id: string, work: () => void) => {
		let isDone = false
		ev.on('messages.upsert', ({ messages }) => {
			if (isDone || !messages.some(({ key }) => key.id === id)) return
			isDone = true
			work()
		})
	}

	ev.on('messages.upsert', ({ messages, type }) =>
		received.push(`${type}:${messages.map(({ message }) => message?.conversation)}`)
	)
	ev.buffer()
	return { ev, received, upsert, during }
}

describe('event-buffer: listeners that act while held messages are sent because the type changed', () => {
	const old = 'append'
	const next = 'notify'
	const fail = () => {
		throw new Error('listener failed')
	}

	it.each([
		['the old', [old], ['append:X0']],
		['the new', [next], ['notify:X0']],
		['the old, then the new', [old, next], ['append:X0', 'notify:X1']],
		['the new, then the old', [next, old], ['notify:X0', 'append:X1']]
	] as const)('sends a message of %s type that a listener adds at once', (_, types, added) => {
		for (const then of [
			[old, next],
			[next, old]
		] as const) {
			const { ev, received, upsert, during } = setup()
			during('A', () => types.forEach((type, i) => upsert(type, `X${i}`)))
			upsert(old, 'A')
			upsert(next, 'B')
			expect(received).toEqual(['append:A', ...added])
			then.forEach((type, i) => upsert(type, `C${i}`))
			ev.flush()
			expect(received.slice(1 + added.length)).toEqual(
				then[0] === old ? ['notify:B', 'append:C0', 'notify:C1'] : ['notify:B,C0', 'append:C1']
			)
			ev.destroy()
		}
	})

	it('ends when a listener answers a limited number of messages', () => {
		const { ev, received, upsert } = setup()
		let added = 0
		ev.on('messages.upsert', ({ type }) => {
			if (type === old && added < 50) upsert(old, `X${added++}`)
		})
		upsert(old, 'A')
		upsert(next, 'B')
		ev.flush()
		expect(received).toHaveLength(52)
		expect(new Set(received).size).toBe(52)
		ev.destroy()
	})

	it('sends many messages of both types that a listener adds', () => {
		const { ev, received, upsert, during } = setup()
		const count = 10_000
		during('A', () => {
			for (let i = 0; i < count; i++) upsert(i % 2 ? next : old, `X${i}`)
		})
		upsert(old, 'A')
		upsert(next, 'B')
		ev.flush()
		expect(received).toHaveLength(count + 2)
		expect(received.at(-2)).toBe(`notify:X${count - 1}`)
		expect(received.at(-1)).toBe('notify:B')
		ev.destroy()
	})

	it('keeps the other held events when a listener throws at a message that was added', () => {
		const { ev, received, upsert, during } = setup()
		const cleared: BaileysEventMap['chats.clear'][] = []
		ev.on('chats.clear', data => cleared.push(data))
		during('A', () => upsert(old, 'X'))
		during('X', fail)
		upsert(old, 'A')
		const clear = { id: CHAT, keepStarred: false, messageRange: {} }
		ev.emit('chats.clear', clear)
		expect(() => upsert(next, 'B')).toThrow('listener failed')
		ev.flush()
		expect(received).toEqual(['append:A', 'append:X', 'append:A'])
		expect(cleared).toEqual([clear])
		ev.destroy()
	})

	it('sends another content for the message that is being sent with its own type', () => {
		const { ev, received, upsert, during } = setup()
		during('A', () => ev.emit('messages.upsert', { messages: [messageOf('A', 'changed')], type: next }))
		upsert(old, 'A')
		upsert(next, 'B')
		ev.flush()
		expect(received).toEqual(['append:A', 'notify:changed', 'notify:B'])
		ev.destroy()
	})

	it('undoes the unread count when a listener reads the message it gets', () => {
		const { ev, upsert, during } = setup()
		const chats: BaileysEventMap['chats.update'][] = []
		ev.on('chats.update', data => chats.push(data))
		during('A', () => ev.emit('messages.update', [{ key: keyOf('A'), update: { status: WAMessageStatus.READ } }]))
		upsert(old, 'A')
		ev.emit('chats.update', [{ id: CHAT, unreadCount: 2 }])
		upsert(next, 'B')
		ev.flush()
		expect(chats).toEqual([[{ id: CHAT, unreadCount: 1 }]])
		ev.destroy()
	})

	it('reports a later update and delete of a message that a listener added', () => {
		const { ev, upsert, during } = setup()
		const events: Partial<BaileysEventMap>[] = []
		during('A', () => upsert(old, 'X', 'Y'))
		upsert(old, 'A')
		upsert(next, 'B')
		ev.process(event => void events.push(event))
		ev.emit('messages.update', [{ key: keyOf('X'), update: { status: WAMessageStatus.READ } }])
		ev.emit('messages.delete', { keys: [keyOf('Y')] })
		ev.flush()
		expect(events).toEqual([
			{
				'messages.upsert': { messages: [messageOf('B')], type: next },
				'messages.update': [{ key: keyOf('X'), update: { status: WAMessageStatus.READ } }],
				'messages.delete': { keys: [keyOf('Y')] }
			}
		])
		ev.destroy()
	})

	it('puts a message that a listener adds into the held history if it is in there', () => {
		const { ev, received, upsert, during } = setup()
		const history: string[] = []
		ev.on('messaging-history.set', ({ messages }) =>
			history.push(...messages.map(({ message }) => message!.conversation!))
		)
		ev.emit('messaging-history.set', { chats: [], contacts: [], messages: [messageOf('H')] })
		during('A', () => ev.emit('messages.upsert', { messages: [messageOf('H', 'changed'), messageOf('X')], type: next }))
		upsert(old, 'A')
		upsert(next, 'B')
		ev.flush()
		expect(received).toEqual(['append:A', 'notify:X', 'notify:B'])
		expect(history).toEqual(['changed'])
		ev.destroy()
	})

	it('sends the held messages once when a listener also flushes', () => {
		for (const isBufferedAgain of [false, true]) {
			const { ev, received, upsert, during } = setup()
			during('A', () => {
				upsert(old, 'X')
				ev.flush()
				if (isBufferedAgain) ev.buffer()
				upsert(old, 'Y')
			})
			upsert(old, 'A')
			upsert(next, 'B')
			ev.flush()
			expect(received).toEqual(['append:A', 'append:X', 'append:Y', 'notify:B'])
			ev.destroy()
		}
	})

	it('keeps the held messages when a listener throws', () => {
		const { ev, received, upsert, during } = setup()
		during('A', () => {
			upsert(next, 'X')
			fail()
		})
		upsert(old, 'A')
		expect(() => upsert(next, 'B')).toThrow('listener failed')
		upsert(old, 'C')
		ev.flush()
		expect(received).toEqual(['append:A', 'notify:X', 'append:A,C'])
		ev.destroy()
	})

	it('puts nothing back when a listener flushes and then throws', () => {
		const { ev, received, upsert, during } = setup()
		during('A', () => {
			ev.flush()
			fail()
		})
		upsert(old, 'A')
		expect(() => upsert(next, 'B')).toThrow('listener failed')
		ev.buffer()
		upsert(next, 'C')
		ev.flush()
		expect(received).toEqual(['append:A', 'notify:C'])
		ev.destroy()
	})

	it('leaves nothing behind when a listener destroys the buffer', () => {
		for (const isFailing of [false, true]) {
			const { ev, upsert, during } = setup()
			during('A', () => {
				ev.destroy()
				if (isFailing) fail()
			})
			upsert(old, 'A')
			if (isFailing) expect(() => upsert(next, 'B')).toThrow('listener failed')
			else upsert(next, 'B')

			const received: unknown[] = []
			ev.process(event => void received.push(event))
			ev.buffer()
			ev.flush()
			expect(received).toEqual([])
			ev.destroy()
		}
	})
})
