import P from 'pino'
import { LIDMappingStore } from '../../Signal/lid-mapping'
import type { SignalDataSet, SignalKeyStoreWithTransaction } from '../../Types'
import { addTransactionCapability } from '../../Utils/auth-utils'

const logger = P({ level: 'silent' })
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

const setup = (wrap: (keys: SignalKeyStoreWithTransaction) => SignalKeyStoreWithTransaction = keys => keys) => {
	const rows = new Map<string, string>()
	const store = { reads: 0, commitMs: 0 }
	const keys = wrap(
		addTransactionCapability(
			{
				get: async (_, ids) => {
					store.reads++
					return Object.fromEntries(ids.filter(id => rows.has(id)).map(id => [id, rows.get(id)])) as never
				},
				set: async (data: SignalDataSet) => {
					if (store.commitMs) await pause(store.commitMs)
					for (const [id, value] of Object.entries(data['lid-mapping'] ?? {})) {
						if (value === null) rows.delete(id)
						else rows.set(id, value)
					}
				}
			},
			logger,
			{ maxCommitRetries: 1, delayBetweenTriesMs: 1 }
		)
	)
	const events: string[] = []
	const lids = new LIDMappingStore(
		keys,
		logger,
		async () => [],
		({ pn, lid }) => events.push(`${pn.split('@')[0]}>${lid.split('@')[0]}`)
	)
	const save = (pn: number, lid: number) => lids.storeLIDPNMappings([{ pn: `${pn}@s.whatsapp.net`, lid: `${lid}@lid` }])
	const lookUp = async (pn: number) =>
		(await lids.getLIDForPN(`${pn}@s.whatsapp.net`, { useUSync: false }))?.split('@')[0]
	return { rows, store, keys, events, save, lookUp }
}

describe('publishing a pair saved in a transaction', () => {
	it.each([false, true])(
		'reports exactly the saved pairs when nobody waits for the save (nested: %s)',
		async nested => {
			const wrong: string[] = []
			const outcomes = new Set<boolean>()
			for (let ticks = 0; ticks < 60; ticks++) {
				const { rows, keys, events, save } = setup()
				let pending!: Promise<unknown>
				await keys.transaction(async () => {
					pending = nested ? keys.transaction(() => save(1, 11), 'inner') : save(1, 11)
					pending.catch(() => {})
					for (let i = 0; i < ticks; i++) await null
				}, 'app')
				await pending.catch(() => {})
				const isSaved = rows.get('1') === '11'
				outcomes.add(isSaved)
				if (events.length !== Number(isSaved)) wrong.push(`${ticks}: saved ${isSaved}, events ${events.length}`)
			}

			expect(wrong).toEqual([])
			expect(outcomes.size).toBe(2)
		}
	)

	it('does not cache the old pair while the new one commits', async () => {
		const stale: number[] = []
		for (let ticks = 0; ticks < 40; ticks++) {
			const { rows, store, keys, save, lookUp } = setup()
			await save(1, 11)
			let pending!: Promise<unknown>
			const app = keys.transaction(async () => {
				pending = save(1, 12)
				pending.catch(() => {})
				for (let i = 0; i < ticks; i++) await null
				store.commitMs = 4
			}, 'app')
			await pause(1)
			await Promise.all([lookUp(1), app, pending.catch(() => {})])
			if ((await lookUp(1)) !== rows.get('1')) stale.push(ticks)
		}

		expect(stale).toEqual([])
	})

	it('reports the pair when the keys are wrapped in another object', async () => {
		const { rows, keys, events, save, lookUp } = setup(keys => ({ ...keys }))
		await keys.transaction(() => save(1, 11), 'app')
		expect(rows.get('1')).toBe('11')
		expect(events).toEqual(['1>11'])
		expect(await lookUp(1)).toBe('11')
	})

	it('still caches other contacts while a transaction is open', async () => {
		const { rows, store, keys, save } = setup()
		rows.set('2', '12').set('12_reverse', '2')
		let end!: () => void
		const ended = new Promise<void>(resolve => (end = resolve))
		let staged!: () => void
		const isStaged = new Promise<void>(resolve => (staged = resolve))
		const app = keys.transaction(async () => {
			await save(1, 11)
			staged()
			await ended
		}, 'app')
		await isStaged
		store.reads = 0
		for (let i = 0; i < 5; i++) await save(2, 12)
		expect(store.reads).toBe(1)
		end()
		await app
	})
})
