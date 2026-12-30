import { jest } from '@jest/globals'
import P from 'pino'
import { makeEventBuffer } from '../../Utils/event-buffer'
import { InboundReceiver, receiverFor, waitForDelivery } from '../../Utils/inbound-decryption'

const logger = P({ level: 'silent' })

describe('the receivers of one login', () => {
	const open = (creds: object) => {
		const ev = makeEventBuffer(logger)
		return { ev, receiver: new InboundReceiver(creds, ev, logger) }
	}

	it('finds each socket by its emitter, and only until it is destroyed', async () => {
		const creds = {}
		const [first, second, third] = [open(creds), open(creds), open(creds)]
		for (const { ev, receiver } of [first, second, third]) expect(receiverFor(creds, ev)).toBe(receiver)

		first.receiver.beginDestroy(() => {})
		await first.receiver.finish()
		expect(receiverFor(creds, first.ev)).toBeUndefined()
		expect(receiverFor(creds, second.ev)).toBe(second.receiver)
		expect(receiverFor(creds, third.ev)).toBe(third.receiver)
	})

	it('keeps the new socket when the old one finishes twice', async () => {
		const creds = {}
		const [old, replacement] = [open(creds), open(creds)]
		old.receiver.beginDestroy(() => {})
		await old.receiver.finish()
		await old.receiver.finish()
		expect(receiverFor(creds, replacement.ev)).toBe(replacement.receiver)

		replacement.receiver.beginDestroy(() => {})
		await replacement.receiver.finish()
		expect(receiverFor(creds, replacement.ev)).toBeUndefined()
	})

	describe('a waiting replacement', () => {
		beforeEach(() => {
			jest.useFakeTimers()
		})
		afterEach(() => {
			jest.useRealTimers()
		})

		const pending = () => {
			const creds = {}
			const old = open(creds)
			const message = { hasUsedKey: true }
			old.receiver.add(message)
			return { creds, message, ...old }
		}

		it('connects once the held events of the old socket are sent', () => {
			const { creds, message, ev, receiver } = pending()
			const connect = jest.fn()
			waitForDelivery(creds, {}, connect)
			ev.buffer()
			receiver.beginDestroy(() => {})
			receiver.release(message)
			expect(connect).not.toHaveBeenCalled()
			ev.flush()
			receiver.checkDelivered()
			expect(connect).toHaveBeenCalledTimes(1)
		})

		it('waits as long as an old socket that is destroyed later', () => {
			const { creds, receiver } = pending()
			const connect = jest.fn()
			waitForDelivery(creds, {}, connect)
			jest.advanceTimersByTime(10_000)
			receiver.beginDestroy(() => {})
			jest.advanceTimersByTime(59_999)
			expect(connect).not.toHaveBeenCalled()
			jest.advanceTimersByTime(1)
			expect(connect).toHaveBeenCalledTimes(1)
		})

		it('waits no longer than an old socket that is being destroyed already', () => {
			const { creds, receiver } = pending()
			const connect = jest.fn()
			receiver.beginDestroy(() => {})
			jest.advanceTimersByTime(10_000)
			waitForDelivery(creds, {}, connect)
			jest.advanceTimersByTime(49_999)
			expect(connect).not.toHaveBeenCalled()
			jest.advanceTimersByTime(1)
			expect(connect).toHaveBeenCalledTimes(1)
		})

		it('does not wait for more than a minute if the old socket is never destroyed', () => {
			const { creds } = pending()
			const connect = jest.fn()
			waitForDelivery(creds, {}, connect)
			jest.advanceTimersByTime(59_999)
			expect(connect).not.toHaveBeenCalled()
			jest.advanceTimersByTime(1)
			expect(connect).toHaveBeenCalledTimes(1)
		})
	})
})
