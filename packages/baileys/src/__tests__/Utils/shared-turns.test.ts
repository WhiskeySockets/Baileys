import { jest } from '@jest/globals'
import { stat } from 'node:fs'
import { firstSharedTurn, sharedTurn } from '../../Utils/shared-turns'

const spin = (ms: number) => {
	const until = performance.now() + ms
	while (performance.now() < until);
}

/** Runs `work` and returns the most steps that were done between two turns of a timer */
const mostStepsInARow = async (work: (step: () => void) => Promise<unknown>) => {
	let steps = 0
	let most = 0
	const timer = setInterval(() => {
		most = Math.max(most, steps)
		steps = 0
	}, 1)
	await work(() => {
		spin(4)
		steps++
	})
	clearInterval(timer)
	return Math.max(most, steps)
}

/** What a connection does with a long backlog: a first step, then more of them with pauses */
const account = async (steps: number, step: () => void | Promise<void>) => {
	await firstSharedTurn()
	for (let i = 0; i < steps; i++) {
		if (i) await sharedTurn()
		await step()
	}
}

const isIdle = async () => {
	for (let i = 0; i < 4; i++) await new Promise(resolve => setTimeout(resolve, 1))
	return !process.getActiveResourcesInfo().includes('Immediate')
}

describe('shared turns', () => {
	// the line is one for the whole process, so also for these tests
	beforeEach(isIdle)

	it('keep the event loop free when many accounts have work at the same moment', async () => {
		const most = await mostStepsInARow(step => Promise.all(Array.from({ length: 40 }, () => account(3, step))))
		// 20 ms are five steps of 4 ms, and the timer may be late for one more turn
		expect(most).toBeLessThanOrEqual(12)
	})

	it('go around in the order the accounts came in', async () => {
		const done: string[] = []
		await Promise.all(['a', 'b', 'c'].map(name => account(3, () => void done.push(name))))
		expect(done.join('')).toBe('abcabcabc')
	})

	it('let one account start at once, and give a due timer its turn at each pause', async () => {
		const { isStartFree, hadTurn } = await new Promise<{ isStartFree: boolean; hadTurn: boolean }>(
			(resolve, reject) => {
				// a file system call calls back in the same phase of the event loop as a socket
				stat(process.execPath, () => {
					const isStartFree = firstSharedTurn() === undefined
					let isDue = false
					setTimeout(() => (isDue = true), 1)
					spin(10)
					sharedTurn().then(() => resolve({ isStartFree, hadTurn: isDue }), reject)
				})
			}
		)
		expect({ isStartFree, hadTurn }).toEqual({ isStartFree: true, hadTurn: true })
	})

	it('go on when an account never finishes its step, and when one fails', async () => {
		const done: string[] = []
		const stuck = account(2, () => new Promise<void>(() => {}))
		const failing = account(2, () => {
			throw new Error('store is closed')
		})
		const others = ['a', 'b'].map(name => account(3, () => void done.push(name)))
		await expect(failing).rejects.toThrow('store is closed')
		await Promise.all(others)
		expect(done.join('')).toBe('ababab')
		void stuck
	})

	it('go on while timers are faked, and after that', async () => {
		jest.useFakeTimers()
		try {
			await account(2, () => {})
			void firstSharedTurn()
		} finally {
			jest.useRealTimers()
		}

		await account(2, () => {})
	})

	it('leave nothing running when the work is done', async () => {
		expect(await isIdle()).toBe(true)
		await Promise.all([account(2, () => {}), account(2, () => {})])
		expect(await isIdle()).toBe(true)
		expect(firstSharedTurn()).toBeUndefined()
		expect(await isIdle()).toBe(true)
	})
})
