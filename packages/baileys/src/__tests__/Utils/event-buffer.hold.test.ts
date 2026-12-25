import { jest } from '@jest/globals'
import P from 'pino'
import { makeEventBuffer } from '../../Utils/event-buffer'

const upsert = { messages: [], type: 'notify' as const }

describe('an event buffer that is destroyed while work still has events to send', () => {
	beforeEach(() => {
		jest.useFakeTimers()
	})
	afterEach(() => {
		jest.useRealTimers()
	})

	const setup = () => {
		const ev = makeEventBuffer(P({ level: 'silent' }))
		const onUpsert = jest.fn()
		ev.on('messages.upsert', onUpsert)
		return { ev, onUpsert }
	}

	it('sends them, and removes the listeners when the work is done', () => {
		const { ev, onUpsert } = setup()
		const release = ev.hold()
		ev.destroy()
		ev.emit('messages.upsert', upsert)
		expect(onUpsert).toHaveBeenCalledTimes(1)

		release()
		ev.emit('messages.upsert', upsert)
		expect(onUpsert).toHaveBeenCalledTimes(1)
	})

	it('removes the listeners after 5 seconds when the work hangs', () => {
		const { ev, onUpsert } = setup()
		const release = ev.hold()
		ev.destroy()
		jest.advanceTimersByTime(4_999)
		ev.emit('messages.upsert', upsert)
		expect(onUpsert).toHaveBeenCalledTimes(1)

		jest.advanceTimersByTime(1)
		ev.emit('messages.upsert', upsert)
		release()
		expect(onUpsert).toHaveBeenCalledTimes(1)
	})
})
