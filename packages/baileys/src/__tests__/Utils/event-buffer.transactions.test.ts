import { expect, it } from '@jest/globals'
import { AsyncLocalStorage } from 'async_hooks'
import P from 'pino'
import { outsideTransactions } from '../../Utils/async-context'
import { addTransactionCapability } from '../../Utils/auth-utils'
import { makeEventBuffer, makeEventBufferWith } from '../../Utils/event-buffer'
import { openInMemory } from '../TestUtils/signal-side'

it.each(['at once', 'after buffering'])('a listener can run outside the transaction that emits, %s', async when => {
	const logger = P({ level: 'silent' })
	const { store, records } = openInMemory()
	const keys = addTransactionCapability(store, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
	const other = addTransactionCapability(openInMemory().store, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
	const ev = makeEventBufferWith(logger, run => outsideTransactions(keys, run))
	const appContext = new AsyncLocalStorage<string>()
	let release = () => {}

	const gate = new Promise<void>(resolve => (release = resolve))
	const seen: unknown[] = []
	const done = new Promise<void>(resolve =>
		ev.on('chats.delete', async () => {
			seen.push(keys.isInTransaction(), other.isInTransaction(), appContext.getStore())
			await gate
			seen.push(keys.isInTransaction())
			await keys.set({ 'device-list': { '1': ['0'] } })
			resolve()
		})
	)
	await appContext.run('of the app', () =>
		other.transaction(
			() =>
				keys.transaction(async () => {
					if (when === 'after buffering') ev.buffer()
					ev.emit('chats.delete', ['222@s.whatsapp.net'])
					if (when === 'after buffering') {
						expect(seen).toEqual([])
						ev.flush()
					}

					expect(keys.isInTransaction()).toBe(true)
				}, 'test'),
			'other'
		)
	)
	release()
	await done
	expect(seen).toEqual([false, true, 'of the app', false])
	// inside a transaction that is over, this would be ignored
	expect(records['device-list']).toEqual({ '1': ['0'] })
})

it('a chat that was read before new messages came reaches listeners outside the transaction that flushes', async () => {
	const logger = P({ level: 'silent' })
	const { store } = openInMemory()
	const keys = addTransactionCapability(store, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
	const ev = makeEventBufferWith(logger, run => outsideTransactions(keys, run))
	const id = '222@s.whatsapp.net'
	const seen: unknown[] = []
	ev.on('chats.update', updates => seen.push([updates, keys.isInTransaction()]))
	await keys.transaction(async () => {
		ev.buffer()
		ev.emit('chats.update', [{ id, unreadCount: 0 }])
		ev.emit('chats.update', [{ id, unreadCount: 2 }])
		ev.flush()
		expect(keys.isInTransaction()).toBe(true)
	}, 'test')
	expect(seen).toEqual([
		[[{ id, unreadCount: 0 }], false],
		[[{ id, unreadCount: 2 }], false]
	])
})

it('an event buffer can be made with map()', () => {
	const [ev] = [P({ level: 'silent' })].map(makeEventBuffer)
	const seen: unknown[] = []
	ev!.on('creds.update', update => seen.push(update))
	ev!.emit('creds.update', { nextPreKeyId: 2 })
	expect(seen).toEqual([{ nextPreKeyId: 2 }])
})
