import { jest } from '@jest/globals'
import { DisconnectReason } from '../../Types'
import { defaultReconnectPolicy } from '../../Utils/reconnect'

const base = {
	error: undefined,
	initiatedBy: 'server' as const,
	attempt: 1,
	isLoggedIn: true
}

/** Deterministic PRNG (Mulberry32) so multi-account fake-clock simulations are reproducible. */
const makeRng = (seed: number) => {
	let state = seed >>> 0
	return () => {
		state = (state + 0x6d2b79f5) >>> 0
		let t = Math.imul(state ^ (state >>> 15), 1 | state)
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296
	}
}

describe('defaultReconnectPolicy', () => {
	afterEach(() => {
		jest.restoreAllMocks()
		jest.useRealTimers()
	})

	describe('515 restartRequired', () => {
		it('reconnects immediately only on the first 515 in a row, including post-pairing', () => {
			expect(
				defaultReconnectPolicy({ ...base, statusCode: DisconnectReason.restartRequired, attempt: 1, isLoggedIn: false })
			).toBe(0)
			expect(
				defaultReconnectPolicy({ ...base, statusCode: DisconnectReason.restartRequired, attempt: 1, isLoggedIn: true })
			).toBe(0)
		})

		it('backs off on repeated 515s without an open in between', () => {
			jest.spyOn(Math, 'random').mockReturnValue(0)
			expect(defaultReconnectPolicy({ ...base, statusCode: DisconnectReason.restartRequired, attempt: 2 })).toBe(1500)
			expect(defaultReconnectPolicy({ ...base, statusCode: DisconnectReason.restartRequired, attempt: 3 })).toBe(3000)
			expect(defaultReconnectPolicy({ ...base, statusCode: DisconnectReason.restartRequired, attempt: 6 })).toBe(22_500)

			jest.spyOn(Math, 'random').mockReturnValue(0.999999)
			expect(defaultReconnectPolicy({ ...base, statusCode: DisconnectReason.restartRequired, attempt: 2 })).toBe(2499)
			expect(defaultReconnectPolicy({ ...base, statusCode: DisconnectReason.restartRequired, attempt: 6 })).toBe(29_999)
		})

		it('stops on repeated 515 when not logged in or when closed locally', () => {
			expect(
				defaultReconnectPolicy({ ...base, statusCode: DisconnectReason.restartRequired, attempt: 2, isLoggedIn: false })
			).toBe(false)
			expect(
				defaultReconnectPolicy({
					...base,
					statusCode: DisconnectReason.restartRequired,
					attempt: 1,
					initiatedBy: 'local'
				})
			).toBe(false)
		})
	})

	describe('proportional jitter bounds, average and cap', () => {
		it.each([
			[1, 750, 1249],
			[2, 1500, 2499],
			[3, 3000, 4999],
			[4, 6000, 9999],
			[5, 12_000, 19_999],
			[6, 22_500, 29_999],
			[20, 22_500, 29_999]
		])('attempt %i stays in [%i, %i] and never exceeds 30 s', (attempt, minExpected, maxExpected) => {
			jest.spyOn(Math, 'random').mockReturnValue(0)
			expect(defaultReconnectPolicy({ ...base, statusCode: 503, attempt })).toBe(minExpected)

			jest.spyOn(Math, 'random').mockReturnValue(0.999999)
			expect(defaultReconnectPolicy({ ...base, statusCode: 503, attempt })).toBe(maxExpected)
		})

		it('keeps the average wait at or below the nominal backoff and avoids piling up at the 30 s cap', () => {
			const rng = makeRng(42)
			jest.spyOn(Math, 'random').mockImplementation(rng)

			const samples = 2_000
			for (const [attempt, expectedMean] of [
				[1, 1000],
				[2, 2000],
				[3, 4000],
				[4, 8000],
				[5, 16_000]
			] as const) {
				let sum = 0
				for (let i = 0; i < samples; i++) {
					sum += defaultReconnectPolicy({ ...base, statusCode: 503, attempt }) as number
				}

				const mean = sum / samples
				expect(mean).toBeGreaterThan(expectedMean * 0.95)
				expect(mean).toBeLessThan(expectedMean * 1.05)
			}

			// At the 30 s cap, values spread uniformly across [22.5 s, 30 s) with no pile-up at the top
			const capValues: number[] = []
			for (let i = 0; i < samples; i++) {
				capValues.push(defaultReconnectPolicy({ ...base, statusCode: 503, attempt: 10 }) as number)
			}

			const atTop = capValues.filter(v => v >= 29_750).length
			expect(Math.max(...capValues)).toBeLessThan(30_000)
			expect(Math.min(...capValues)).toBeGreaterThanOrEqual(22_500)
			// 250 / 7500 = 3.3% expected in the top 250 ms bucket (a clamped cap would put ~50% here)
			expect(atTop).toBeLessThan(samples * 0.08)
		})
	})

	describe('immediate reconnect after a stable connection', () => {
		it.each([DisconnectReason.connectionClosed, DisconnectReason.connectionLost])(
			'stays immediate (< 250 ms) on first drop (%i) after 10 s open',
			statusCode => {
				jest.spyOn(Math, 'random').mockReturnValue(0)
				expect(defaultReconnectPolicy({ ...base, statusCode, attempt: 1, openForMs: 10_000 })).toBe(0)

				jest.spyOn(Math, 'random').mockReturnValue(0.999999)
				expect(defaultReconnectPolicy({ ...base, statusCode, attempt: 1, openForMs: 10_000 })).toBe(249)
			}
		)
	})

	describe('fake-clock multi-account simulations', () => {
		it('spreads 50 accounts across wider waves under repeated 503 refusals', () => {
			jest.useFakeTimers()
			jest.spyOn(Math, 'random').mockImplementation(makeRng(1337))

			const waveTimes: number[][] = [[], [], [], []]
			const scheduleAccount = (attempt: number) => {
				const delay = defaultReconnectPolicy({ ...base, statusCode: 503, attempt })
				if (delay === false) return
				setTimeout(() => {
					waveTimes[attempt - 1]!.push(Date.now())
					if (attempt < 4) scheduleAccount(attempt + 1)
				}, delay)
			}

			const t0 = Date.now()
			for (let i = 0; i < 50; i++) scheduleAccount(1)
			jest.advanceTimersByTime(25_000)

			const spread = (times: number[]) => Math.max(...times) - Math.min(...times)
			expect(waveTimes[0]).toHaveLength(50)
			expect(waveTimes[1]).toHaveLength(50)
			expect(waveTimes[2]).toHaveLength(50)
			expect(waveTimes[3]).toHaveLength(50)

			// Wave 1 (~500 ms), Wave 2 (~1.5 s), Wave 3 (~3.5 s), Wave 4 (~6+ s) — much wider than fixed 250 ms
			expect(spread(waveTimes[0]!)).toBeGreaterThan(400)
			expect(spread(waveTimes[1]!)).toBeGreaterThan(1000)
			expect(spread(waveTimes[2]!)).toBeGreaterThan(2000)
			expect(spread(waveTimes[3]!)).toBeGreaterThan(3500)
			// Average cumulative arrival stays close to 1 + 2 + 4 + 8 = 15 s
			const avgWave4 = waveTimes[3]!.reduce((a, b) => a + (b - t0), 0) / 50
			expect(avgWave4).toBeGreaterThan(13_500)
			expect(avgWave4).toBeLessThan(16_500)
		})

		it('prevents a 515 loop when 50 accounts receive repeated restartRequired errors', () => {
			jest.useFakeTimers()
			jest.spyOn(Math, 'random').mockImplementation(makeRng(2026))

			let totalAttempts = 0
			let immediateAttempts = 0
			const t0 = Date.now()

			const on515 = (attempt: number) => {
				const delay = defaultReconnectPolicy({
					...base,
					statusCode: DisconnectReason.restartRequired,
					attempt
				})
				if (delay === false) return
				setTimeout(() => {
					totalAttempts += 1
					if (Date.now() === t0) immediateAttempts += 1
					if (Date.now() - t0 < 3_000) on515(attempt + 1)
				}, delay)
			}

			for (let i = 0; i < 50; i++) on515(1)
			jest.advanceTimersByTime(3_000)

			// First 515 per account fires at t=0, then attempt 2 backs off to [1.5 s, 2.5 s) -> ~100 total in 3 s
			expect(immediateAttempts).toBe(50)
			expect(totalAttempts).toBe(100)
		})

		it('reconnects a single stable account immediately and backs off if the immediate retry fails', () => {
			jest.useFakeTimers()
			jest.spyOn(Math, 'random').mockReturnValue(0.5)

			const t0 = Date.now()
			const arrivals: number[] = []

			const delay1 = defaultReconnectPolicy({
				...base,
				statusCode: DisconnectReason.connectionClosed,
				attempt: 1,
				openForMs: 15_000
			}) as number
			setTimeout(() => {
				arrivals.push(Date.now() - t0)
				const delay2 = defaultReconnectPolicy({
					...base,
					statusCode: DisconnectReason.connectionClosed,
					attempt: 2,
					openForMs: 0
				}) as number
				setTimeout(() => {
					arrivals.push(Date.now() - t0)
				}, delay2)
			}, delay1)

			jest.advanceTimersByTime(5_000)
			expect(arrivals).toEqual([125, 2125])
		})
	})
})
