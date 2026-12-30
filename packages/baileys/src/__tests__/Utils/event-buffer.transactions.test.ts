import { describe, expect, it } from '@jest/globals'
import { AsyncLocalStorage } from 'async_hooks'
import P from 'pino'
import type { SignalKeyStoreWithRecordTransaction } from '../../Types'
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

const logger = P({ level: 'silent' })
const makeKeys = () =>
	addTransactionCapability({ get: async () => ({}), set: async () => {} }, logger, {
		maxCommitRetries: 1,
		delayBetweenTriesMs: 1
	})
const row = (text: string) => ({ session: { a: Buffer.from(text) } })
const records = [{ type: 'session', id: 'a' }] as const

type Work = () => Promise<void>
const locks: Record<string, (keys: SignalKeyStoreWithRecordTransaction, work: Work) => Promise<void>> = {
	'a key': (keys, work) => keys.transaction(work, 'chat'),
	'a record': (keys, work) => keys.transactWith({ records }, work)
}
const deliveries = ['on', 'process', 'on, after a buffer'] as const

describe('an app that waits for a listener in its own transaction', () => {
	it.each(Object.keys(locks).flatMap(lock => deliveries.map(delivery => [lock, delivery] as const)))(
		'goes on when the listener uses the same lock, with %s and %s',
		async (lock, delivery) => {
			const keys = makeKeys()
			const ev = makeEventBuffer(logger)
			const steps: unknown[] = []
			await locks[lock]!(keys, async () => {
				await keys.set(row('from the app'))
				await new Promise<void>((resolve, reject) => {
					const listener = async () => {
						await locks[lock]!(keys, async () => void steps.push('locked'))
						steps.push(String((await keys.get('session', ['a'])).a))
						await keys.set(row('from the listener'))
						resolve()
					}

					if (delivery === 'process') ev.process(() => listener().catch(reject))
					else ev.on('creds.update', () => void listener().catch(reject))
					if (delivery === 'on, after a buffer') ev.buffer()
					ev.emit('creds.update', { nextPreKeyId: 2 })
					ev.flush()
				})
				steps.push(String((await keys.get('session', ['a'])).a))
			})
			expect(steps).toEqual(['locked', 'from the app', 'from the listener'])
		}
	)
})
