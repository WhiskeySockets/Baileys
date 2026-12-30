import { stat } from 'fs'
import { mapYielding, nextTurn } from '../../Utils/map-yielding'

const turn = () => new Promise<void>(resolve => setImmediate(resolve))
const spin = (ms: number) => {
	const until = performance.now() + ms
	while (performance.now() < until);
}

describe('mapYielding', () => {
	it('keeps the order of the items and runs at most `concurrency` workers at once', async () => {
		let running = 0
		let mostRunning = 0
		const items = Array.from({ length: 12 }, (_, i) => i)

		const result = await mapYielding(
			items,
			async item => {
				mostRunning = Math.max(mostRunning, ++running)
				// later items finish first
				for (let i = item; i < items.length; i++) await turn()
				running--
				return item * 2
			},
			{ concurrency: 4 }
		)

		expect(mostRunning).toBe(4)
		expect(result).toEqual(items.map(item => item * 2))
	})

	it('gives the event loop a turn after each slice of work', async () => {
		let done = 0
		const seen: number[] = []
		const watch = () => {
			seen.push(done)
			if (done < 20) setImmediate(watch)
		}

		setImmediate(watch)
		await mapYielding(
			Array.from({ length: 20 }),
			async () => {
				spin(2)
				done++
			},
			{ sliceMs: 5 }
		)

		expect(seen.length).toBeGreaterThan(2)
		expect(seen[0]).toBeLessThan(20)
	})

	it('finishes a short list without yielding', async () => {
		let yielded = false
		const immediate = setImmediate(() => {
			yielded = true
		})

		await mapYielding([1, 2, 3], async item => item, { sliceMs: 1000 })
		clearImmediate(immediate)

		expect(yielded).toBe(false)
	})

	it('still runs every item with no time per slice or no concurrency', async () => {
		await expect(mapYielding([1, 2, 3], async item => item * 2, { sliceMs: 0 })).resolves.toEqual([2, 4, 6])
		await expect(mapYielding([1, 2, 3], async item => item * 2, { concurrency: 0 })).resolves.toEqual([2, 4, 6])
	})

	it('returns an empty list for no items', async () => {
		await expect(mapYielding([], async item => item)).resolves.toEqual([])
	})

	it('rejects with the error of a failed worker', async () => {
		await expect(
			mapYielding([1, 2, 3], async item => {
				if (item === 2) throw new Error('nope')
				return item
			})
		).rejects.toThrow('nope')
	})
})

describe('nextTurn', () => {
	it('lets a timer that is due run, also after a socket read', async () => {
		const hadTurn = await new Promise<boolean>((resolve, reject) => {
			// a file system call calls back in the same phase of the event loop as a socket
			stat(process.execPath, () => {
				let isDue = false
				setTimeout(() => (isDue = true), 1)
				const until = performance.now() + 10
				while (performance.now() < until);
				nextTurn().then(() => resolve(isDue), reject)
			})
		})
		expect(hadTurn).toBe(true)
	})
})
