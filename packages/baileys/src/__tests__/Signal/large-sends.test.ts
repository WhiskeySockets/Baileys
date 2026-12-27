import { jest } from '@jest/globals'
import { setTimeout as sleep } from 'node:timers/promises'
import { joinLargeSends } from '../../Utils/message-turns'

const pass = () => new Promise<void>(resolve => setImmediate(resolve))
const PLACES = 16

describe('large sends at the same time', () => {
	const joined: Array<{ end: () => void }> = []
	/** joins `count` sends and notes in `started` which ones got a place */
	const join = (count: number, started: number[]) =>
		Array.from({ length: count }, (_, i) => {
			const send = joinLargeSends()
			joined.push(send)
			void send.place.then(() => started.push(i))
			return send
		})
	const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i)

	afterEach(() => {
		for (const send of joined.splice(0)) send.end()
	})

	it('start in the order they came, each one when another has ended', async () => {
		const started: number[] = []
		const sends = join(PLACES + 5, started)
		await pass()
		expect(started).toEqual(range(0, PLACES))
		sends[3]!.end()
		await pass()
		expect(started).toEqual(range(0, PLACES + 1))
		// ending twice doesn't let two in
		sends[3]!.end()
		await pass()
		expect(started).toEqual(range(0, PLACES + 1))
		for (const send of sends) send.end()
		await pass()
		expect(started).toEqual(range(0, PLACES + 5))
	})

	it('give no place away twice when some end while they wait', async () => {
		const started: number[] = []
		const sends = join(PLACES + 6, started)
		await pass()
		for (const send of sends.slice(PLACES, PLACES + 5)) send.end()
		await pass()
		// those that ended are let go at once, the last one still waits
		expect(started).toEqual(range(0, PLACES + 5))
		sends[0]!.end()
		await pass()
		expect(started).toEqual(range(0, PLACES + 6))

		for (const send of sends) send.end()
		const next: number[] = []
		join(PLACES + 1, next)
		await pass()
		expect(next).toEqual(range(0, PLACES))
	})

	it('do not wait for long when the ones before them hang', async () => {
		const started: number[] = []
		const sends = join(PLACES * 2 + 1, started)
		await sleep(300)
		expect(started).toHaveLength(PLACES)
		await sleep(400)
		expect(started).toHaveLength(PLACES * 2)
		// the time of the first ones was up, so their end frees nothing
		for (const send of sends.slice(0, PLACES)) send.end()
		await pass()
		expect(started).toHaveLength(PLACES * 2)
	})

	it('go on while an app fakes the timers in its tests', async () => {
		jest.useFakeTimers()
		try {
			const started: number[] = []
			join(PLACES + 1, started)
			await sleep(700)
			expect(started).toHaveLength(PLACES + 1)
		} finally {
			jest.useRealTimers()
		}
	})
})
