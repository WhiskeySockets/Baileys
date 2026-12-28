import { jest } from '@jest/globals'
import type { EventEmitter } from 'events'
import P from 'pino'
import type { BaileysEventMap } from '../../Types'
import { makeEventBuffer } from '../../Utils/event-buffer'

const CHAT = '1@s.whatsapp.net'
const upsert = (id: string, type: 'append' | 'notify' = 'notify'): BaileysEventMap['messages.upsert'] => ({
	messages: [{ key: { remoteJid: CHAT, id }, message: { conversation: id } }],
	type
})
const clear: BaileysEventMap['chats.clear'] = { id: CHAT, keepStarred: false, messageRange: {} }

const setup = () => {
	const logger = P({ level: 'silent' })
	const logged = jest.spyOn(logger, 'error')
	const ev = makeEventBuffer(logger)
	const seen: string[] = []
	const listen = (name = '') => {
		ev.on('messages.upsert', ({ messages, type }) => seen.push(`${name}${type} ${messages.map(({ key }) => key.id)}`))
		ev.on('chats.clear', () => seen.push(`${name}clear`))
		ev.on('agent.update', () => seen.push(`${name}agent`))
	}

	return { ev, logged, seen, listen }
}

const fail = (error: Error) => () => {
	throw error
}

describe('a listener that throws', () => {
	const error = new Error('first')

	it('stops neither the messages in the same flush nor the events after them', () => {
		const { ev, logged, seen, listen } = setup()
		ev.on('chats.update', fail(error))
		listen()
		ev.process(events => void seen.push(`process ${Object.keys(events)}`))
		ev.buffer()
		ev.emit('chats.update', [{ id: CHAT, unreadCount: 1 }])
		ev.emit('messages.upsert', upsert('A'))
		ev.emit('chats.clear', clear)
		expect(() => ev.flush()).toThrow(error)
		const all = ['notify A', 'process chats.update,messages.upsert', 'clear', 'process chats.clear']
		expect(seen).toEqual(all)
		// the caller has it
		expect(logged).not.toHaveBeenCalled()
		ev.flush()
		expect(seen).toEqual(all)
	})

	it('does not stop the single events after the one it fails on', () => {
		const { ev, seen, listen } = setup()
		ev.on('chats.clear', fail(error))
		listen()
		ev.buffer()
		ev.emit('chats.clear', clear)
		ev.emit('agent.update', { id: '1' } as BaileysEventMap['agent.update'])
		expect(() => ev.flush()).toThrow(error)
		expect(seen).toEqual(['clear', 'agent'])
	})

	it.each([true, false])('does not stop the other listeners, with a buffer: %s', isBuffered => {
		const { ev, seen, listen } = setup()
		listen('1 ')
		ev.on('messages.upsert', fail(error))
		listen('2 ')
		ev.process(() => void seen.push('process'))
		if (isBuffered) ev.buffer()
		const send = () => {
			ev.emit('messages.upsert', upsert('A'))
			ev.flush()
		}

		expect(send).toThrow(error)
		expect(seen).toEqual(['1 notify A', '2 notify A', 'process'])
	})

	it('gives its error to the caller, and those of later ones are logged', () => {
		const { ev, logged, seen, listen } = setup()
		const second = new Error('second')
		const third = new Error('third')
		ev.on('messages.upsert', fail(error))
		ev.on('messages.upsert', fail(second))
		ev.on('chats.clear', fail(third))
		listen()
		ev.buffer()
		ev.emit('messages.upsert', upsert('A'))
		ev.emit('chats.clear', clear)
		expect(() => ev.flush()).toThrow(error)
		expect(seen).toEqual(['notify A', 'clear'])
		expect(logged.mock.calls.map(([data]) => data)).toEqual([{ err: second }, { err: third }])
	})

	it('does not stop the new message when it fails on held ones of another type, and its error is logged', () => {
		const { ev, logged, seen, listen } = setup()
		ev.on('messages.upsert', ({ type }) => {
			if (type === 'append') throw error
		})
		listen()
		ev.buffer()
		ev.emit('messages.upsert', upsert('A', 'append'))
		ev.emit('messages.upsert', upsert('B'))
		expect(logged).toHaveBeenCalledWith({ err: error }, expect.any(String))
		ev.flush()
		expect(seen).toEqual(['append A', 'notify B'])
	})

	it.each(['after a function', 'at the time limit'])(
		'has its error logged when a timer ends the buffer %s',
		async when => {
			jest.useFakeTimers()
			try {
				const { ev, logged, seen, listen } = setup()
				ev.on('messages.upsert', fail(error))
				listen()
				const emit = async () => {
					ev.emit('messages.upsert', upsert('A'))
				}

				if (when === 'after a function') {
					await ev.createBufferedFunction(emit)()
				} else {
					ev.buffer()
					await emit()
				}

				jest.advanceTimersByTime(30_000)
				expect(seen).toEqual(['notify A'])
				expect(logged).toHaveBeenCalledWith({ err: error }, expect.any(String))
			} finally {
				jest.useRealTimers()
			}
		}
	)
})

describe('listeners', () => {
	it('can flush, and each event still comes once and in order', () => {
		const { ev, seen, listen } = setup()
		ev.on('chats.update', () => {
			ev.buffer()
			ev.emit('messages.upsert', upsert('B'))
			ev.flush()
			throw new Error('failed')
		})
		listen()
		ev.buffer()
		ev.emit('chats.update', [{ id: CHAT, unreadCount: 1 }])
		ev.emit('messages.upsert', upsert('A'))
		ev.emit('chats.clear', clear)
		expect(() => ev.flush()).toThrow('failed')
		expect(seen).toEqual(['notify B', 'notify A', 'clear'])
	})

	it('get an event that is on its way also when they are removed, and none after it', () => {
		const { ev, seen } = setup()
		const second = () => void seen.push('second')
		const first = () => {
			seen.push('first')
			ev.off('chats.clear', first)
			ev.off('chats.clear', second)
		}

		ev.on('chats.clear', first)
		ev.on('chats.clear', second)
		ev.emit('chats.clear', clear)
		ev.emit('chats.clear', clear)
		expect(seen).toEqual(['first', 'second'])
	})

	it('are called once after `once()`, also when they throw', () => {
		const { ev } = setup()
		const emitter = ev.on('agent.update', () => {}) as unknown as EventEmitter
		const listener = jest.fn(fail(new Error('failed')))
		emitter.once('chats.clear', listener)
		expect(() => ev.emit('chats.clear', clear)).toThrow('failed')
		expect(ev.emit('chats.clear', clear)).toBe(true)
		expect(listener).toHaveBeenCalledTimes(1)
	})

	it('that reject leave the rejection to the process, as before', async () => {
		const { ev, logged, seen, listen } = setup()
		const rejection = Promise.reject(new Error('rejected'))
		const handled = [jest.spyOn(rejection, 'then'), jest.spyOn(rejection, 'catch')]
		ev.on('messages.upsert', () => rejection)
		listen()
		expect(ev.emit('messages.upsert', upsert('A'))).toBe(true)
		for (const spy of handled) expect(spy).not.toHaveBeenCalled()
		await expect(rejection).rejects.toThrow('rejected')
		expect(seen).toEqual(['notify A'])
		expect(logged).not.toHaveBeenCalled()
	})

	it('get nothing after the buffer was destroyed in the middle of a flush', () => {
		const { ev, seen, listen } = setup()
		ev.on('chats.update', () => ev.destroy())
		listen()
		ev.buffer()
		ev.emit('chats.update', [{ id: CHAT, unreadCount: 1 }])
		ev.emit('messages.upsert', upsert('A'))
		ev.emit('chats.clear', clear)
		ev.flush()
		expect(seen).toEqual([])
		expect(ev.emit('chats.clear', clear)).toBe(false)
	})
})
