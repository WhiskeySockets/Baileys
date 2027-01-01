import { jest } from '@jest/globals'
import { EventEmitter } from 'events'
import P from 'pino'
import { type BaileysEventMap, WAMessageStatus } from '../../Types'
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

	it('delivers a full burst with its statuses in order when a chat listener fails', () => {
		const { ev, seen, listen } = setup()
		const ids = Array.from({ length: 500 }, (_, i) => `M${i}`)
		const statuses: unknown[] = []
		const status = WAMessageStatus.DELIVERY_ACK
		ev.on('chats.update', fail(error))
		listen()
		ev.on('messages.upsert', ({ messages }) => statuses.push(...messages.map(message => message.status)))
		ev.buffer()
		for (const id of ids) {
			ev.emit('messages.upsert', upsert(id))
			ev.emit('messages.update', [{ key: { remoteJid: CHAT, id }, update: { status } }])
			ev.emit('chats.update', [{ id: CHAT, unreadCount: 1 }])
		}

		expect(() => ev.flush()).toThrow(error)
		ev.flush()
		expect(seen).toEqual([`notify ${ids.join(',')}`])
		expect(statuses).toEqual(ids.map(() => status))
		ev.destroy()
	})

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
	const error = new Error('first')
	it('keeps changes on the recovered message when a listener flushes the same id again', () => {
		const { ev } = setup()
		const first = upsert('A')
		const next = upsert('A')
		const received: BaileysEventMap['messages.upsert']['messages'] = []
		ev.on('messages.upsert', ({ messages, requestId }) => {
			received.push(...messages)
			if (!requestId) return
			ev.flush()
			ev.buffer()
			ev.emit('messages.upsert', next)
			ev.flush()
		})

		ev.buffer()
		ev.emit('messages.upsert', upsert('A'))
		ev.emit('messages.update', [{ key: { remoteJid: CHAT, id: 'A' }, update: { starred: true } }])
		ev.emit('messages.upsert', { ...first, requestId: 'request' })
		expect(received).toHaveLength(2)
		expect(received[0]).toBe(first.messages[0])
		expect(received[0]?.starred).toBe(true)
		expect(received[1]).toBe(next.messages[0])
		expect(received[1]?.starred).toBeUndefined()
		ev.destroy()
	})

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

	const turn = () => new Promise(resolve => setImmediate(resolve))

	it('that reject are logged by the name of the event, and stop nothing', async () => {
		const { ev, logged, seen, listen } = setup()
		const error = Object.assign(new Error('rejected'), { command: { args: ['private key'] } })
		ev.on('messages.upsert', async () => fail(error)())
		listen()
		expect(ev.emit('messages.upsert', upsert('A'))).toBe(true)
		ev.buffer()
		ev.emit('messages.upsert', upsert('B'))
		expect(() => ev.flush()).not.toThrow()
		await turn()
		expect(seen).toEqual(['notify A', 'notify B'])
		expect(logged).toHaveBeenCalledTimes(2)
		expect(logged).toHaveBeenCalledWith(
			{ err: expect.objectContaining({ message: 'rejected', stack: error.stack }), event: 'messages.upsert' },
			'an async listener failed'
		)
		expect(JSON.stringify(logged.mock.calls)).not.toContain('private key')
	})

	it.each(['on', 'once', 'process'] as const)('that fail to save the credentials say so, with `%s`', async method => {
		const { ev, logged } = setup()
		const save = async () => fail(new Error('database away'))()
		if (method === 'process') ev.process(save)
		else (ev.on('agent.update', () => {}) as unknown as EventEmitter)[method]('creds.update', save)
		ev.emit('creds.update', { accountSyncCounter: 1 })
		await turn()
		expect(logged.mock.calls).toEqual([
			[
				{ err: expect.objectContaining({ message: 'database away' }), event: 'creds.update' },
				'a listener of creds.update failed, the credentials may not be saved'
			]
		])
	})

	it('of `process()` are logged with their events, also when they change the map', async () => {
		const { ev, logged } = setup()
		ev.process(async map => {
			delete map['creds.update']
			throw error
		})
		ev.emit('creds.update', { accountSyncCounter: 1 })
		await turn()
		expect(logged).toHaveBeenCalledWith(
			{ err: expect.objectContaining({ message: 'first' }), event: 'creds.update' },
			'a listener of creds.update failed, the credentials may not be saved'
		)
	})

	it('of `process()` that throw are logged like those that reject', async () => {
		const { ev, logged } = setup()
		ev.process(fail(error))
		ev.emit('chats.clear', clear)
		await turn()
		expect(logged).toHaveBeenCalledWith(
			{ err: expect.objectContaining({ message: 'first' }), event: 'chats.clear' },
			'an async listener failed'
		)
	})

	it('that reject with nothing, or after the buffer was destroyed, are logged too', async () => {
		const { ev, logged } = setup()
		ev.on('chats.clear', () => Promise.reject(undefined))
		ev.emit('chats.clear', clear)
		ev.destroy()
		await turn()
		expect(logged).toHaveBeenCalledTimes(1)
	})

	it.each([true, false])(
		'that reject go to an `error` listener if the app has one, captureRejections: %s',
		async global => {
			const before = EventEmitter.captureRejections
			EventEmitter.captureRejections = global
			try {
				const { ev, logged } = setup()
				const error = new Error('rejected')
				const onError = jest.fn()
				const emitter = ev.on('creds.update', async () => fail(error)()) as unknown as EventEmitter
				emitter.on('error', onError)
				ev.emit('creds.update', { accountSyncCounter: 1 })
				await turn()
				expect(onError.mock.calls).toEqual([[error]])
				expect(logged).not.toHaveBeenCalled()
			} finally {
				EventEmitter.captureRejections = before
			}
		}
	)

	it('that reject while the app removes its `error` listener are logged', async () => {
		const { ev, logged } = setup()
		const onError = jest.fn()
		const emitter = ev.on('creds.update', async () => {
			queueMicrotask(() => ev.destroy())
			throw error
		}) as unknown as EventEmitter
		emitter.on('error', onError)
		ev.emit('creds.update', { accountSyncCounter: 1 })
		await turn()
		expect(onError).not.toHaveBeenCalled()
		expect(logged).toHaveBeenCalledTimes(1)
	})

	it('of `error` are called as in any emitter, and without one the error is thrown', () => {
		const { ev } = setup()
		const emitter = ev.on('agent.update', () => {}) as unknown as EventEmitter
		const error = new Error('original')
		const emit = () => ev.emit('error' as 'agent.update', error as unknown as BaileysEventMap['agent.update'])
		expect(emit).toThrow('original')
		const second = jest.fn()
		emitter.once('error', fail(new Error('failed')))
		emitter.on('error', second)
		expect(emit).toThrow('failed')
		expect(second).not.toHaveBeenCalled()
		expect(emit).not.toThrow()
		expect(second).toHaveBeenCalledWith(error)
	})

	it('are found by the function of the app, each time it was registered', () => {
		const { ev } = setup()
		const emitter = ev.on('agent.update', () => {}) as unknown as EventEmitter
		const listener = jest.fn()
		ev.on('chats.clear', listener)
		ev.on('chats.clear', listener)
		emitter.once('chats.clear', listener)
		expect(emitter.listeners('chats.clear')).toEqual([listener, listener, listener])
		ev.off('chats.clear', listener)
		expect(emitter.listenerCount('chats.clear')).toBe(2)
		ev.emit('chats.clear', clear)
		expect(listener).toHaveBeenCalledTimes(2)
		ev.off('chats.clear', listener)
		ev.emit('chats.clear', clear)
		expect(listener).toHaveBeenCalledTimes(3)
		ev.off('chats.clear', listener)
		expect(ev.emit('chats.clear', clear)).toBe(true)
		expect(listener).toHaveBeenCalledTimes(3)
		expect(() => emitter.on('chats.clear', undefined as never)).toThrow('listener')
		expect(() => emitter.once('chats.clear', undefined as never)).toThrow('listener')
	})

	it('are called once after `once()`, also when they emit the event again', () => {
		const { ev } = setup()
		const listener = jest.fn()
		let isAgain = false
		const emitter = ev.on('chats.clear', () => {
			if (isAgain) return
			isAgain = true
			ev.emit('chats.clear', clear)
		}) as unknown as EventEmitter
		emitter.once('chats.clear', listener)
		ev.emit('chats.clear', clear)
		expect(listener).toHaveBeenCalledTimes(1)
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
