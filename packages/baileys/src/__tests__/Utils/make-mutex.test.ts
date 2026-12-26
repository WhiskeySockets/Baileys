import { describe, expect, it } from '@jest/globals'
import { makeLockManager } from '../../Utils/lock-manager'
import { makeKeyedMutex, makeMutex } from '../../Utils/make-mutex'

type Run = <T>(task: () => Promise<T> | T) => Promise<T>

const locks: [name: string, make: () => Run][] = [
	['makeMutex', () => makeMutex().mutex],
	[
		'makeKeyedMutex',
		() => {
			const { mutex } = makeKeyedMutex()
			return task => mutex('key', task)
		}
	],
	[
		'withLock',
		() => {
			const { withLock } = makeLockManager()
			return task => withLock({ namespace: 'session', id: 'a' }, task)
		}
	],
	[
		'withLocks',
		() => {
			const { withLocks } = makeLockManager()
			const refs = ['a', 'b'].map(id => ({ namespace: 'session', id }))
			return task => withLocks(refs, task)
		}
	]
]

/** Counts how many tasks hold the lock at the same time */
const makeHolderCount = () => {
	const count = { now: 0, max: 0 }
	const hold = async (turns = 3) => {
		count.now++
		count.max = Math.max(count.max, count.now)
		for (let i = 0; i < turns; i++) await Promise.resolve()
		count.now--
	}

	return { count, hold }
}

describe.each(locks)('%s', (_name, make) => {
	it('makes a call from the synchronous part of a task wait for that task', async () => {
		const run = make()
		const { count, hold } = makeHolderCount()
		const inner: Promise<void>[] = []
		const outer = run(() => {
			inner.push(run(() => hold()))
			return hold()
		})
		const later = run(() => hold())
		await Promise.all([outer, later])
		await Promise.all(inner)
		expect(count).toEqual({ now: 0, max: 1 })
	})

	it('passes on what a task returns or throws, and goes on with the next one', async () => {
		const run = make()
		const results = await Promise.allSettled([
			run(() => 1),
			run(() => {
				throw new Error('thrown')
			}),
			run(async () => {
				throw new Error('rejected')
			}),
			run(async () => 2)
		])
		expect(results).toEqual([
			{ status: 'fulfilled', value: 1 },
			{ status: 'rejected', reason: new Error('thrown') },
			{ status: 'rejected', reason: new Error('rejected') },
			{ status: 'fulfilled', value: 2 }
		])
		await expect(run(() => 3)).resolves.toBe(3)
	})

	it('has one holder at a time and keeps the order, whenever calls arrive', async () => {
		let seed = 0
		const random = (below: number) => {
			seed = (seed * 1103515245 + 12345) & 0x7fffffff
			return seed % below
		}

		for (let round = 1; round <= 200; round++) {
			seed = round
			const run = make()
			const { count, hold } = makeHolderCount()
			const asked: number[] = []
			const started: number[] = []
			const calls: Promise<void>[] = []
			const call = (depth: number) => {
				const id = asked.length
				asked.push(id)
				const isFailing = random(4) === 0
				const task = async () => {
					started.push(id)
					const held = hold(random(5))
					if (depth < 2 && random(3) === 0) call(depth + 1)
					await held
					if (isFailing) throw new Error('failed')
				}

				calls.push(run(task).catch(() => {}))
			}

			for (let i = 0; i < 8; i++) {
				call(0)
				for (let turns = random(8); turns > 0; turns--) await Promise.resolve()
			}

			// a task can add calls until the last one is done
			for (let done = 0; done < calls.length; ) {
				done = calls.length
				await Promise.all(calls)
			}

			expect({ round, ...count, started }).toEqual({ round, now: 0, max: 1, started: asked })
		}
	})
})
