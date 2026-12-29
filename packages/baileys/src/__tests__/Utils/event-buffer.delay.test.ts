import { jest } from '@jest/globals'
import P from 'pino'
import { makeEventBuffer } from '../../Utils/event-buffer'

const setup = () => {
	const logger = P({ level: 'silent' })
	const ev = makeEventBuffer(logger)
	const seen: string[] = []
	ev.on('chats.update', chats => seen.push(...chats.map(({ id }) => id!)))
	const emit = (id: string) => ev.emit('chats.update', [{ id, archived: true }])
	/** a buffered function that emits, then runs until the test ends it */
	const start = (id: string) => {
		let end = () => {}

		const isEnded = new Promise<void>(resolve => (end = resolve))
		const isDone = ev.createBufferedFunction(async () => {
			emit(id)
			await isEnded
		})()
		return async () => {
			end()
			await isDone
		}
	}

	return { ev, logger, seen, emit, start, work: ev.createBufferedFunction(async (id: string) => emit(id)) }
}

describe('the delay after a buffered function', () => {
	beforeEach(() => {
		jest.useFakeTimers()
	})
	afterEach(() => {
		jest.useRealTimers()
	})

	it('is over at once after a quiet time', async () => {
		const { seen, work } = setup()
		await work('first')
		jest.advanceTimersByTime(1)
		expect(seen).toEqual(['first'])

		jest.advanceTimersByTime(100)
		await work('second')
		jest.advanceTimersByTime(1)
		expect(seen).toEqual(['first', 'second'])
	})

	it('lasts until 100 ms after the events before, and all that come within it go out together', async () => {
		const { ev, seen, work } = setup()
		const batches: number[] = []
		ev.on('chats.update', chats => batches.push(chats.length))
		await work('first')
		jest.advanceTimersByTime(1)
		for (const id of ['second', 'third', 'fourth']) {
			jest.advanceTimersByTime(30)
			await work(id)
		}

		jest.advanceTimersByTime(8)
		expect(seen).toEqual(['first'])
		jest.advanceTimersByTime(2)
		expect(seen).toEqual(['first', 'second', 'third', 'fourth'])
		expect(batches).toEqual([1, 3])
	})

	it.each([
		['a function', ({ ev }: ReturnType<typeof setup>) => ev.createBufferedFunction(async () => {})()],
		[
			'a buffer',
			async ({ ev }: ReturnType<typeof setup>) => {
				ev.buffer()
				ev.flush()
			}
		]
	])('does not count from %s without events', async (_name, runEmpty) => {
		const test = setup()
		await runEmpty(test)
		jest.advanceTimersByTime(1)
		await test.work('first')
		jest.advanceTimersByTime(1)
		expect(test.seen).toEqual(['first'])
	})

	it('counts from an event that is never merged with others too', async () => {
		const { ev, seen, work } = setup()
		ev.buffer()
		ev.emit('chats.clear', { id: '1@s.whatsapp.net', keepStarred: false, messageRange: {} })
		ev.flush()
		await work('first')
		jest.advanceTimersByTime(99)
		expect(seen).toEqual([])
		jest.advanceTimersByTime(1)
		expect(seen).toEqual(['first'])
	})

	it('is not longer when the clock is set back', async () => {
		const { seen, work } = setup()
		await work('first')
		jest.advanceTimersByTime(1)
		jest.setSystemTime(Date.now() - 3_600_000)
		await work('second')
		jest.advanceTimersByTime(100)
		expect(seen).toEqual(['first', 'second'])
	})

	it('does not end a buffer that starts after a flush', async () => {
		const { ev, seen, emit, work } = setup()
		await work('first')
		ev.flush()
		expect(seen).toEqual(['first'])

		jest.advanceTimersByTime(10)
		ev.buffer()
		emit('second')
		jest.advanceTimersByTime(1_000)
		expect(seen).toEqual(['first'])
		expect(ev.isBuffering()).toBe(true)

		ev.flush()
		expect(seen).toEqual(['first', 'second'])
	})

	it('ends when a buffer starts within it, and does not end that buffer', async () => {
		const { ev, seen, emit, work } = setup()
		await work('first')
		jest.advanceTimersByTime(1)
		await work('second')
		jest.advanceTimersByTime(50)
		expect(seen).toEqual(['first'])
		ev.buffer()
		expect(seen).toEqual(['first', 'second'])
		emit('third')
		jest.advanceTimersByTime(1_000)
		expect(seen).toEqual(['first', 'second'])
		expect(ev.isBuffering()).toBe(true)

		ev.flush()
		expect(seen).toEqual(['first', 'second', 'third'])
	})

	it('is over for the next function too when a flush came before the end of one', async () => {
		const { ev, seen, start, work } = setup()
		ev.buffer()
		const end = start('first')
		ev.flush()
		await end()
		// long enough for a timer that finds nothing to send
		jest.advanceTimersByTime(200)

		await work('late')
		jest.advanceTimersByTime(100)
		expect(seen).toEqual(['first', 'late'])
	})

	it('does not end a buffer that starts after a flush, before the end of the function', async () => {
		const { ev, seen, emit, start } = setup()
		const end = start('first')
		ev.flush()
		ev.buffer()
		emit('second')
		await end()
		jest.advanceTimersByTime(1_000)
		expect(seen).toEqual(['first'])
		expect(ev.isBuffering()).toBe(true)

		ev.flush()
		expect(seen).toEqual(['first', 'second'])
	})

	it('does not start again with every function that comes within it', async () => {
		const { seen, work } = setup()
		const waiting: number[] = []
		for (let i = 0; i < 40; i++) {
			await work(`${i}`)
			jest.advanceTimersByTime(50)
			waiting.push(i + 1 - seen.length)
		}

		expect(Math.max(...waiting)).toBeLessThanOrEqual(2)
	})

	it('still comes after a flush when functions always overlap', async () => {
		const { ev, seen, start } = setup()
		const waiting: number[] = []
		let end = start('0')
		ev.flush()
		for (let i = 1; i < 40; i++) {
			const next = start(`${i}`)
			await end()
			end = next
			jest.advanceTimersByTime(50)
			waiting.push(i + 1 - seen.length)
		}

		expect(Math.max(...waiting)).toBeLessThanOrEqual(3)
	})

	it.each([
		['the delay', 1, async ({ work }: ReturnType<typeof setup>) => work('first')],
		[
			'the time limit',
			30_000,
			async ({ ev, emit }: ReturnType<typeof setup>) => {
				ev.buffer()
				emit('first')
			}
		]
	])('logs the error of a listener after %s, and the process goes on', async (_name, wait, hold) => {
		const test = setup()
		const logged = jest.spyOn(test.logger, 'error')
		const error = new Error('listener failed')
		test.ev.on('chats.update', () => {
			throw error
		})
		await hold(test)
		expect(() => jest.advanceTimersByTime(wait)).not.toThrow()
		expect(test.seen).toEqual(['first'])
		expect(logged).toHaveBeenCalledWith({ err: error }, expect.any(String))
	})

	it('ends when a buffer starts within it, which also starts when a listener throws', async () => {
		const { ev, emit, logger, seen, work } = setup()
		const logged = jest.spyOn(logger, 'error')
		const error = new Error('listener failed')
		await work('first')
		ev.on('chats.update', () => {
			throw error
		})
		expect(() => ev.buffer()).not.toThrow()
		expect(seen).toEqual(['first'])
		expect(logged).toHaveBeenCalledWith({ err: error }, expect.any(String))
		emit('second')
		jest.advanceTimersByTime(1_000)
		expect(seen).toEqual(['first'])
	})

	it('is over with destroy()', async () => {
		const { ev, seen, work } = setup()
		// the logger has a timer of its own
		const before = jest.getTimerCount()
		await work('first')
		// the delay and the time limit
		expect(jest.getTimerCount()).toBe(before + 2)
		ev.destroy()
		expect(jest.getTimerCount()).toBe(before)
		jest.advanceTimersByTime(1_000)
		expect(seen).toEqual([])
	})

	it('does not start when a function ends after destroy()', async () => {
		const { ev, start, work } = setup()
		const before = jest.getTimerCount()
		const end = start('first')
		await work('second')
		ev.destroy()
		await end()
		expect(jest.getTimerCount()).toBe(before)
	})
})

describe('buffered messages when one of another type comes', () => {
	const message = (id: string) => ({ key: { remoteJid: '1@s.whatsapp.net', id } })
	const setupMessages = () => {
		const { ev, logger } = setup()
		const seen: string[] = []
		ev.on('messages.upsert', ({ messages, type }) => seen.push(...messages.map(({ key }) => `${type} ${key.id}`)))
		ev.buffer()
		for (const id of ['1', '2']) ev.emit('messages.upsert', { messages: [message(id)], type: 'append' })
		return {
			ev,
			logger,
			seen,
			receiveNew: () => ev.emit('messages.upsert', { messages: [message('3')], type: 'notify' })
		}
	}

	it('go out once and do not lose the new one when a listener throws, and the error is logged', () => {
		const { ev, logger, seen, receiveNew } = setupMessages()
		const error = new Error('listener failed')
		const logged = jest.spyOn(logger, 'error')
		ev.on('messages.upsert', ({ type }) => {
			if (type === 'append') throw error
		})
		receiveNew()
		expect(logged).toHaveBeenCalledWith({ err: error }, expect.any(String))
		ev.flush()
		expect(seen).toEqual(['append 1', 'append 2', 'notify 3'])
	})

	it('go out once when a listener flushes', () => {
		const { ev, seen, receiveNew } = setupMessages()
		ev.on('messages.upsert', () => void ev.flush())
		receiveNew()
		ev.flush()
		expect(seen).toEqual(['append 1', 'append 2', 'notify 3'])
	})
})
