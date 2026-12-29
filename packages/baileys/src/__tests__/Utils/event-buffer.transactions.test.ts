import P from 'pino'
import type { SignalKeyStoreWithRecordTransaction } from '../../Types'
import { addTransactionCapability } from '../../Utils/auth-utils'
import { makeEventBuffer } from '../../Utils/event-buffer'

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
