import { jest } from '@jest/globals'
import type { BaileysEventMap, BufferedEventData, ChatUpdate, WAMessageKey } from '../../Types'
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

type Sent = Partial<BaileysEventMap>

const key = (id: string): WAMessageKey => ({ remoteJid: '1@s.whatsapp.net', id, fromMe: false })

/** One of every event that is merged, each about a chat, contact or message of its own, in the order listeners get them */
const EVENTS: { [E in keyof BaileysEventMap]?: () => BaileysEventMap[E] } = {
	'messaging-history.set': () => ({ chats: [{ id: 'history' }], contacts: [], messages: [], isLatest: true }),
	'chats.upsert': () => [{ id: 'upserted' }],
	'chats.update': () => [{ id: 'updated', name: 'Name' }],
	'chats.delete': () => ['deleted'],
	'messages.upsert': () => ({ messages: [{ key: key('new'), message: { conversation: 'hi' } }], type: 'notify' }),
	'messages.update': () => [{ key: key('updated'), update: { starred: true } }],
	'messages.delete': () => ({ keys: [key('deleted')] }),
	'messages.reaction': () => [{ key: key('reacted'), reaction: { key: key('reaction'), text: '👍' } }],
	'message-receipt.update': () => [{ key: key('received'), receipt: { userJid: 'user', receiptTimestamp: 1 } }],
	'contacts.upsert': () => [{ id: 'contact', name: 'Name' }],
	'contacts.update': () => [{ id: 'other contact', notify: 'Name' }],
	'groups.update': () => [{ id: 'group', subject: 'Subject' }]
}
const NAMES = Object.keys(EVENTS) as (keyof BaileysEventMap)[]

const setup = () => {
	const ev = makeEventBuffer(logger)
	const sent: Sent[] = []
	ev.process(events => {
		sent.push(events)
	})
	const emit = (name: keyof BaileysEventMap) => ev.emit(name, EVENTS[name]!())
	return { ev, sent, emit }
}

describe('event buffer: what a flush sends', () => {
	it.each(NAMES)('sends %s with any other event, once', first => {
		const { ev, sent, emit } = setup()
		for (const second of NAMES) {
			if (first === second) continue
			ev.buffer()
			emit(first)
			emit(second)
			ev.flush()
			// history only sends a chat once, but still goes out
			expect(sent.map(events => Object.keys(events))).toEqual([NAMES.filter(name => name === first || name === second)])

			ev.buffer()
			expect(ev.flush()).toBe(true)
			expect(sent.splice(0)).toHaveLength(1)
		}

		ev.destroy()
	})

	it('leaves what the app kept as it was', () => {
		const { ev, sent, emit } = setup()
		ev.buffer()
		for (const name of NAMES) emit(name)
		ev.flush()
		const before = structuredClone(sent[0])

		ev.buffer()
		for (const name of NAMES) emit(name)
		ev.flush()
		ev.destroy()
		expect(Object.keys(before!)).toHaveLength(NAMES.length)
		expect(sent[0]).toEqual(before)
	})

	it('sends what was added before an error in the same event', () => {
		const { ev, sent } = setup()
		ev.buffer()
		expect(() => ev.emit('groups.update', [{ id: 'group', subject: 'Subject' }, null as never])).toThrow(TypeError)
		expect(() => ev.emit('chats.update', [{ id: 'chat', name: 'Name' }, null as never])).toThrow(TypeError)
		ev.flush()
		ev.destroy()
		expect(sent).toEqual([
			{ 'groups.update': [{ id: 'group', subject: 'Subject' }], 'chats.update': [{ id: 'chat', name: 'Name' }] }
		])
	})
})

describe('event buffer: conditional chat updates', () => {
	const update = (conditional: ChatUpdate['conditional']): ChatUpdate => ({ id: 'waiting', name: 'Name', conditional })

	it('sends the updates before one whose condition throws', () => {
		const { ev, sent } = setup()
		const failing = update(() => {
			throw new Error('condition')
		})
		ev.buffer()
		expect(() => ev.emit('chats.update', [{ id: 'chat', name: 'Name' }, failing])).toThrow('condition')
		ev.flush()
		ev.destroy()
		expect(sent).toEqual([{ 'chats.update': [{ id: 'chat', name: 'Name' }] }])
	})

	it('sends the updates before one whose condition flushes, once', () => {
		const { ev, sent } = setup()
		const flushing = update(() => {
			ev.flush()
			return false
		})
		ev.buffer()
		ev.emit('chats.update', [{ id: 'chat', name: 'Name' }, flushing])
		expect(sent).toEqual([{ 'chats.update': [{ id: 'chat', name: 'Name' }] }])

		ev.buffer()
		ev.flush()
		ev.destroy()
		expect(sent).toHaveLength(1)
	})

	it('sends what a condition adds to the held events, also when it is asked again later', () => {
		const { ev, sent } = setup()
		const condition = jest.fn((data: BufferedEventData) => {
			data.groupUpdates.group = { id: 'group' }
			return data.chatUpserts.waiting ? true : undefined
		})
		ev.buffer()
		ev.emit('chats.update', [update(condition)])
		ev.flush()
		ev.buffer()
		ev.flush()
		expect(sent.splice(0)).toEqual([{ 'groups.update': [{ id: 'group' }] }])

		ev.buffer()
		ev.emit('chats.upsert', [{ id: 'waiting' }])
		ev.flush()
		ev.destroy()
		expect(condition).toHaveBeenCalledTimes(2)
		expect(sent).toEqual([{ 'chats.upsert': [{ id: 'waiting', name: 'Name' }], 'groups.update': [{ id: 'group' }] }])
	})

	it('does not put later events into the held events a condition kept', () => {
		const { ev } = setup()
		let kept: BufferedEventData | undefined
		ev.buffer()
		ev.emit('chats.update', [
			update(data => {
				kept = data
				return true
			})
		])
		ev.emit('chats.delete', ['deleted'])
		ev.flush()
		ev.buffer()
		ev.emit('groups.update', [{ id: 'group' }])
		ev.destroy()
		expect([...kept!.chatDeletes]).toEqual(['deleted'])
		expect(kept!.groupUpdates).toEqual({})
	})
})
