import { describe, expect, it, jest } from '@jest/globals'
import { EventEmitter } from 'events'
import P from 'pino'
import type { BaileysEventEmitter, BaileysEventMap, MessageUpsertType } from '../../Types'
import { makeEventBuffer } from '../../Utils/event-buffer'

type Upsert = BaileysEventMap['messages.upsert']

const upsert = (id: string, type: MessageUpsertType = 'notify'): Upsert => ({
	messages: [{ key: { remoteJid: '1@s.whatsapp.net', id, fromMe: false }, message: { conversation: id } }],
	type
})

const describeUpsert = ({ messages, type }: Upsert) => `${messages.map(({ key }) => key.id).join('+')}/${type}`

const setup = () => {
	const ev = makeEventBuffer(P({ level: 'silent' }))
	const log: string[] = []
	const note = (text: string) => () => {
		log.push(text)
	}

	return { ev, log, note }
}

describe('event delivery', () => {
	it('goes to the listeners in order and then to the process handlers, buffered or not', () => {
		const { ev, log, note } = setup()
		ev.process(events => void log.push(`process ${Object.keys(events).join()}`))
		ev.on('messages.upsert', note('first'))
		ev.on('messages.upsert', note('second'))
		ev.on('chats.clear', note('clear'))

		ev.emit('messages.upsert', upsert('a'))
		expect(log.splice(0)).toEqual(['first', 'second', 'process messages.upsert'])

		ev.buffer()
		ev.emit('chats.clear', { id: '1@s.whatsapp.net', keepStarred: false, messageRange: {} })
		ev.emit('messages.upsert', upsert('b'))
		expect(log).toEqual([])
		ev.flush()
		expect(log).toEqual(['first', 'second', 'process messages.upsert', 'clear', 'process chats.clear'])
	})

	// not in the types, but bots use it
	describe("the 'event' channel", () => {
		type Channel = BaileysEventEmitter<{ event: Partial<BaileysEventMap> }>

		it('gives a bot the same as process, in the order they were added, until it stops', () => {
			const { ev, log, note } = setup()
			const channel = ev as unknown as Channel
			const listener = (events: Partial<BaileysEventMap>) => void log.push(`channel ${Object.keys(events).join()}`)
			ev.process(note('first'))
			channel.on('event', listener)
			ev.process(note('last'))
			ev.on('messages.upsert', note('listener'))

			ev.emit('messages.upsert', upsert('a'))
			expect(log.splice(0)).toEqual(['listener', 'first', 'channel messages.upsert', 'last'])

			ev.buffer()
			ev.emit('messages.upsert', upsert('b'))
			ev.emit('chats.update', [{ id: '1@s.whatsapp.net' }])
			ev.flush()
			expect(log.splice(0)).toEqual(['listener', 'first', 'channel chats.update,messages.upsert', 'last'])

			channel.off('event', listener)
			ev.emit('messages.upsert', upsert('c'))
			expect(log).toEqual(['listener', 'first', 'last'])
		})

		it('takes an object with events from a bot', () => {
			const { ev, log } = setup()
			ev.on('messages.upsert', event => void log.push(describeUpsert(event)))
			ev.on('messages.delete', () => void log.push('deleted'))
			;(ev as unknown as Channel).emit('event', {
				'messages.upsert': upsert('a'),
				'messages.delete': { jid: '1@s.whatsapp.net', all: true }
			})
			expect(log).toEqual(['a/notify', 'deleted'])
		})

		it('is left out while nobody listens to it', () => {
			const { ev, note } = setup()
			ev.on('messages.upsert', note('listener'))
			const emit = jest.spyOn(EventEmitter.prototype, 'emit')
			const rawListeners = jest.spyOn(EventEmitter.prototype, 'rawListeners')
			try {
				ev.emit('messages.upsert', upsert('a'))
				expect(emit.mock.calls.map(([name]) => name)).toEqual(['messages.upsert'])
				expect(rawListeners).not.toHaveBeenCalled()
			} finally {
				emit.mockRestore()
				rawListeners.mockRestore()
			}
		})
	})

	it('keeps to the process handlers there were when the event came', () => {
		const { ev, log, note } = setup()
		const stop: (() => void)[] = []
		ev.on('messages.upsert', () => {
			log.push('listener')
			stop.pop()?.()
			if (log.length === 1) ev.process(note('added'))
		})
		stop.push(ev.process(note('removed')))

		ev.emit('messages.upsert', upsert('a'))
		expect(log.splice(0)).toEqual(['listener', 'removed'])
		ev.emit('messages.upsert', upsert('b'))
		expect(log).toEqual(['listener', 'added'])
	})

	it('stops only its own registration, also when stopped twice', () => {
		const { ev, log, note } = setup()
		const handler = note('handler')
		const stop = ev.process(handler)
		ev.process(handler)
		stop()
		stop()
		ev.emit('messages.upsert', upsert('a'))
		expect(log).toEqual(['handler'])
	})

	it('lets a throwing listener reach the caller of emit and flush, and is usable afterwards', () => {
		const { ev, log, note } = setup()
		ev.on('messages.upsert', ({ messages }) => {
			log.push(`listener ${messages[0]!.key.id}`)
			if (messages[0]!.key.id !== 'c') throw new Error('listener failed')
		})
		ev.process(note('process'))
		expect(() => ev.emit('messages.upsert', upsert('a'))).toThrow('listener failed')

		ev.buffer()
		ev.emit('messages.upsert', upsert('b'))
		expect(() => ev.flush()).toThrow('listener failed')
		expect(ev.isBuffering()).toBe(false)

		ev.emit('messages.upsert', upsert('c'))
		expect(log).toEqual(['listener a', 'listener b', 'listener c', 'process'])
	})

	it('turns a process handler that throws into a rejection, and still reaches the next one', () => {
		const { ev, log, note } = setup()
		const failure = new Error('handler failed')
		// replaced, as the test runner fails a test for a rejection that nobody handles
		const reject = jest.spyOn(Promise, 'reject').mockImplementation(() => new Promise<never>(() => {}))
		try {
			ev.process(() => {
				throw failure
			})
			ev.process(note('next'))
			expect(ev.emit('messages.upsert', upsert('a'))).toBe(true)
			expect(log).toEqual(['next'])
			expect(reject.mock.calls).toEqual([[failure]])
		} finally {
			reject.mockRestore()
		}
	})

	it("hands failed handlers to the 'error' listener if the bot has turned that on", async () => {
		EventEmitter.captureRejections = true
		try {
			const { ev, log, note } = setup()
			const channel = ev as unknown as BaileysEventEmitter<{ event: Partial<BaileysEventMap>; error: Error }>
			const fail = (text: string) => async () => {
				throw new Error(text)
			}

			channel.on('error', ({ message }) => void log.push(message))
			ev.process(fail('process failed'))
			channel.on('event', fail('channel failed'))
			ev.on('messages.upsert', note('listener'))
			for (const isBuffered of [false, true]) {
				if (isBuffered) ev.buffer()
				ev.emit('messages.upsert', upsert('a'))
				ev.flush()
				await new Promise(resolve => setImmediate(resolve))
				const [first, ...failures] = log.splice(0)
				expect(first).toBe('listener')
				expect(failures.sort()).toEqual(['channel failed', 'process failed'])
			}
		} finally {
			EventEmitter.captureRejections = false
		}
	})

	it('starts a query that a process handler returns, even if it only runs once somebody waits for it', async () => {
		const { ev, log } = setup()
		const query = {
			then(resolve: () => void) {
				log.push('query ran')
				resolve()
			}
		}
		ev.process(() => query as Promise<void>)
		ev.emit('messages.upsert', upsert('a'))
		await Promise.resolve()
		expect(log).toEqual(['query ran'])
	})

	it('answers emit, on and off as an event emitter does', () => {
		const { ev } = setup()
		const listener = () => {}

		expect(ev.emit('messages.upsert', upsert('a'))).toBe(true)
		expect(ev.on('messages.upsert', listener)).toBeDefined()
		expect(ev.off('messages.upsert', listener)).toBeDefined()
	})

	it('reaches no process handler after removeAllListeners without a name', () => {
		const { ev, log, note } = setup()
		ev.process(note('process'))
		ev.on('messages.upsert', note('listener'))

		// the public type asks for a name, but it was always possible without one
		;(ev.removeAllListeners as (event?: string) => void)()
		ev.emit('messages.upsert', upsert('a'))
		expect(log).toEqual([])
	})

	describe('while a buffered batch goes out because the type changes', () => {
		it('delivers each message once when a listener flushes', () => {
			const { ev, log } = setup()
			ev.on('messages.upsert', event => {
				log.push(describeUpsert(event))
				if (event.type === 'notify') ev.flush()
			})
			ev.buffer()
			ev.emit('messages.upsert', upsert('a'))
			ev.emit('messages.upsert', upsert('b', 'append'))
			expect(log).toEqual(['a/notify', 'b/append'])
			expect(ev.isBuffering()).toBe(false)
		})

		it('keeps a message that a listener emits', () => {
			const { ev, log } = setup()
			ev.on('messages.upsert', event => {
				log.push(describeUpsert(event))
				if (log.length === 1) ev.emit('messages.upsert', upsert('inner'))
			})
			ev.buffer()
			ev.emit('messages.upsert', upsert('a'))
			ev.emit('messages.upsert', upsert('b', 'append'))
			ev.flush()
			expect(log).toEqual(['a/notify', 'b/append', 'inner/notify'])
		})

		it('leaves out a message that a listener emitted when it is deleted before the flush', () => {
			const { ev, log } = setup()
			ev.on('messages.upsert', event => {
				log.push(describeUpsert(event))
				if (event.messages[0]!.key.id !== 'a') return
				const [one, two] = ['one', 'two'].map(id => upsert(id).messages[0]!)
				ev.emit('messages.upsert', { messages: [one!, two!], type: 'notify' })
			})
			ev.on('messages.delete', event => void log.push(`delete ${'keys' in event && event.keys[0]!.id}`))
			ev.buffer()
			ev.emit('messages.upsert', upsert('a'))
			ev.emit('messages.upsert', upsert('b', 'append'))
			ev.emit('messages.delete', { keys: [upsert('one').messages[0]!.key] })
			ev.flush()
			expect(log.splice(0)).toEqual(['a/notify', 'b/append', 'delete one', 'two/notify'])

			ev.buffer()
			ev.emit('messages.upsert', upsert('a'))
			ev.emit('messages.upsert', upsert('b', 'append'))
			ev.emit('messages.delete', { keys: ['one', 'two'].map(id => upsert(id).messages[0]!.key) })
			ev.flush()
			expect(log).toEqual(['a/notify', 'b/append', 'delete one'])
		})

		it('ends when a listener answers each message with another one', () => {
			const { ev, log } = setup()
			ev.on('messages.upsert', event => {
				log.push(describeUpsert(event))
				if (log.length > 20) throw new Error('this never ends')
				if (ev.isBuffering()) ev.emit('messages.upsert', upsert(`re-${event.messages[0]!.key.id}`, event.type))
			})
			ev.buffer()
			ev.emit('messages.upsert', upsert('a'))
			ev.emit('messages.upsert', upsert('b', 'append'))
			ev.emit('messages.upsert', upsert('c'))
			ev.flush()
			expect(log).toEqual(['a/notify', 'b/append', 'c/notify', 're-a/notify', 're-b/append'])
		})

		it('survives a listener that destroys the buffer', () => {
			const { ev, log } = setup()
			ev.on('messages.upsert', event => {
				log.push(describeUpsert(event))
				ev.destroy()
			})
			ev.buffer()
			ev.emit('messages.upsert', upsert('a'))
			ev.emit('messages.upsert', upsert('b', 'append'))
			expect(log).toEqual(['a/notify'])
		})

		it('gives single events only to process handlers once it is destroyed, also in the middle of a flush', () => {
			const { ev, log, note } = setup()
			ev.on('messages.upsert', () => {
				ev.destroy()
				ev.on('chats.clear', note('clear'))
				ev.on('chat-assignment.update', note('assignment'))
				ev.process(events => void log.push(`process ${Object.keys(events).join()}`))
			})
			ev.buffer()
			ev.emit('messages.upsert', upsert('a'))
			ev.emit('chat-assignment.update', { assignments: [] } as never)
			ev.flush()
			expect(log.splice(0)).toEqual(['process chat-assignment.update'])

			ev.emit('chats.clear', { id: '1@s.whatsapp.net', keepStarred: false, messageRange: {} })
			expect(log).toEqual(['process chats.clear'])
		})
	})
})
