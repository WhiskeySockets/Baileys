import { jest } from '@jest/globals'
import { execFileSync } from 'child_process'
import { EventEmitter } from 'events'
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

	it('that return a promise and are no async functions leave its rejection to the app, as before', async () => {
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

	it('leave as many unhandled rejections as with any emitter', () => {
		const listeners = {
			'async () => { throw new Error() }': 1,
			'async function () { await null; throw new Error() }': 1,
			'(async () => { throw new Error() }).bind(null)': 1,
			// the app handles this one itself
			'() => { const p = Promise.reject(new Error()); p.catch(() => {}); return p }': 0,
			'() => Promise.reject(new Error())': 1
		}
		const script = `
			import { makeEventBuffer } from ${JSON.stringify(new URL('../../Utils/event-buffer.ts', import.meta.url).href)}
			let count = 0
			process.on('unhandledRejection', () => count++)
			const log = () => {}
			const counts = []
			for (const listener of [${Object.keys(listeners).join()}]) {
				const ev = makeEventBuffer({ warn: log, error: log, debug: log, trace: log, info: log })
				ev.on('messages.upsert', listener)
				ev.emit('messages.upsert', { messages: [], type: 'notify' })
				await new Promise(resolve => setTimeout(resolve, 5))
				counts.push(count)
				count = 0
			}
			console.log(JSON.stringify(counts))
			process.exit()`
		// a process of its own, as the test runner takes the rejections of this one
		const args = process.versions.bun ? ['-e', script] : ['--import', 'tsx', '--input-type=module', '-e', script]
		const counts = JSON.parse(execFileSync(process.execPath, args, { encoding: 'utf8' }))
		expect(counts).toEqual(Object.values(listeners))
	}, 30_000)

	// it waits for the handlers of messages, which must not hide a rejection or show it twice
	it.each(['creds.update', 'messages.upsert'] as const)(
		'of `%s` that reject go once to the error handler of an app that asks Node for that',
		async event => {
			const before = EventEmitter.captureRejections
			EventEmitter.captureRejections = true
			try {
				const { ev } = setup()
				const error = new Error('rejected')
				const onError = jest.fn()
				const emitter = ev.on(event, async () => fail(error)()) as unknown as EventEmitter
				emitter.on('error', onError)
				if (event === 'messages.upsert') ev.emit(event, upsert('A'))
				else ev.emit(event, { accountSyncCounter: 1 })
				await new Promise(resolve => setImmediate(resolve))
				expect(onError.mock.calls).toEqual([[error]])
			} finally {
				EventEmitter.captureRejections = before
			}
		}
	)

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
