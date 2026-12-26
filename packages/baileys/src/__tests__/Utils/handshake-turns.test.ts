import { jest } from '@jest/globals'
import {
	beginHandshake,
	endHandshakeTurns,
	resumeHandshakeTurns,
	takeHandshakeTurn,
	withHandshakeRoom
} from '../../Utils/handshake-turns'

const pass = () => new Promise<void>(resolve => setImmediate(resolve))
const idle = async () => {
	for (let i = 0; i < 3; i++) await pass()
}

// only work takes time here, so a slow computer changes nothing
let clock = 0
beforeAll(() => void jest.spyOn(performance, 'now').mockImplementation(() => clock))
afterAll(() => void jest.restoreAllMocks())
const work = (ms: number) => void (clock += ms)

/** counts how often the event loop went on, until `stop` */
const countPasses = () => {
	const counter = { passes: 0, stop: () => clearImmediate(next) }
	const count = () => {
		counter.passes++
		next = setImmediate(count)
	}

	let next = setImmediate(count)
	return counter
}

/** `count` handshakes of `ms` each, all asked for at once. `log` gets the name when one starts. */
const handshakes = (connection: object, count: number, { ms = 0, name = '', log = [] as string[] } = {}) =>
	Promise.all(
		Array.from({ length: count }, async () => {
			await takeHandshakeTurn(connection)
			log.push(name)
			work(ms)
		})
	)

describe('handshake turns', () => {
	beforeEach(idle)
	afterEach(idle)

	it('start at once when nothing else is waiting', async () => {
		const counter = countPasses()
		const connection = {}
		// one after the other too, as for the devices of one contact
		for (let i = 0; i < 5; i++) await takeHandshakeTurn(connection)
		expect(counter.passes).toBe(0)
		counter.stop()
	})

	it('let the event loop go on after 8 ms, however many connections there are', async () => {
		const counter = countPasses()
		const inPass = new Map<number, number>()
		const one = async () => {
			await takeHandshakeTurn({})
			inPass.set(counter.passes, (inPass.get(counter.passes) ?? 0) + 1)
			work(3)
		}

		await Promise.all(Array.from({ length: 30 }, one))
		counter.stop()
		// the third one ends after 9 ms
		expect([...inPass.values()]).toEqual(Array(10).fill(3))
	})

	it.each([
		['8 ms, when that is less', 2, 8],
		['the same', 20, 20],
		['32 ms, when that is more', 200, 32]
	])('get as much time as the other work in the process: %s', async (_, otherWork, expected) => {
		const counter = countPasses()
		const inPass = new Map<number, number>()
		let next = setImmediate(function others() {
			work(otherWork)
			next = setImmediate(others)
		})
		await Promise.all(
			Array.from({ length: 150 }, async () => {
				await takeHandshakeTurn({})
				inPass.set(counter.passes, (inPass.get(counter.passes) ?? 0) + 1)
				work(1)
			})
		)
		clearImmediate(next)
		counter.stop()
		const [first, ...rest] = inPass.values()
		expect(first).toBe(8)
		// the last one has what is left
		expect(new Set(rest.slice(0, -1))).toEqual(new Set([expected]))
	})

	it('get 8 ms again after a break', async () => {
		const connection = {}
		// all of them use up their time, and one has to wait
		const all = handshakes({}, 1, { ms: 9 })
		const waits = handshakes(connection, 1)
		await all
		// the turn ends in the next tick, and the pass after that
		await new Promise<void>(resolve => process.nextTick(resolve))
		endHandshakeTurns(connection)
		await waits
		await idle()
		work(1_000)

		const counter = countPasses()
		let inFirstPass = 0
		await Promise.all(
			Array.from({ length: 40 }, async () => {
				await takeHandshakeTurn({})
				if (!counter.passes) inFirstPass++
				work(1)
			})
		)
		counter.stop()
		expect(inFirstPass).toBe(8)
	})

	it('wait for the next pass when the time is used up, also when nothing else is waiting', async () => {
		const counter = countPasses()
		const passes: number[] = []
		// timers that are due together run in the same pass, each after the turn before it has ended
		await Promise.all(
			Array.from({ length: 3 }, async () => {
				await new Promise(resolve => setTimeout(resolve, 5))
				await takeHandshakeTurn({})
				passes.push(counter.passes)
				work(9)
			})
		)
		counter.stop()
		expect(new Set(passes).size).toBe(3)
	})

	it('count everything that follows from a handshake without waiting for I/O', async () => {
		const counter = countPasses()
		const inPass = new Set<number>()
		const one = async () => {
			await takeHandshakeTurn({})
			for (let i = 0; i < 20; i++) await undefined
			inPass.add(counter.passes)
			work(9)
		}

		await Promise.all(Array.from({ length: 5 }, one))
		counter.stop()
		expect(inPass.size).toBe(5)
	})

	it('go from one connection to the next, so a large group does not hold up the others', async () => {
		const log: string[] = []
		const large = handshakes({}, 200, { ms: 0.1, name: 'large', log })
		const small = ['a', 'b', 'c'].map(name => handshakes({}, 2, { name, log }))
		await Promise.all(small)
		// the large group was first, and has one turn in each round
		expect(log.filter(name => name === 'large')).toHaveLength(8)
		expect(log.filter(name => name !== 'large')).toEqual(['a', 'a', 'b', 'b', 'c', 'c'])
		await large
		expect(log).toHaveLength(206)
	})

	it('are shared by up to four of a connection, so that they can be saved together', async () => {
		const connection = {}
		const counter = countPasses()
		const inPass = new Map<number, number>()
		await Promise.all(
			Array.from({ length: 10 }, async () => {
				await takeHandshakeTurn(connection)
				inPass.set(counter.passes, (inPass.get(counter.passes) ?? 0) + 1)
				work(9)
			})
		)
		counter.stop()
		expect([...inPass.values()]).toEqual([4, 4, 2])
	})

	it('keep the order within a connection', async () => {
		const connection = {}
		const order: number[] = []
		await Promise.all(
			Array.from({ length: 20 }, async (_, i) => {
				await takeHandshakeTurn(connection)
				order.push(i)
			})
		)
		expect(order).toEqual(Array.from({ length: 20 }, (_, i) => i))
	})

	it('go on when one fails and when one never ends', async () => {
		const failing = takeHandshakeTurn({}).then(() => {
			throw new Error('bad keys')
		})
		const never = takeHandshakeTurn({}).then(() => new Promise(() => {}))
		const others = handshakes({}, 5, { ms: 3 })
		await expect(failing).rejects.toThrow('bad keys')
		await others
		await expect(Promise.race([never, 'still open'])).resolves.toBe('still open')
	})

	it('leave nothing behind', async () => {
		const immediates = () => process.getActiveResourcesInfo().filter(name => name === 'Immediate').length
		const before = immediates()
		await handshakes({}, 10, { ms: 2 })
		await idle()
		expect(immediates()).toBe(before)
	})

	it('do not hold up a connection that is over, until it is back', async () => {
		const connection = {}
		const log: string[] = []
		const others = Promise.all(Array.from({ length: 5 }, () => handshakes({}, 1, { ms: 9, name: 'other', log })))
		const own = handshakes(connection, 5, { name: 'own', log })
		endHandshakeTurns(connection)
		await own
		await takeHandshakeTurn(connection)
		expect(log.filter(name => name === 'other').length).toBeLessThanOrEqual(1)

		resumeHandshakeTurns(connection)
		await handshakes(connection, 1, { name: 'back', log })
		expect(log.filter(name => name === 'other').length).toBeGreaterThan(1)
		await others
	})

	it('are taken before the records are read, and once more if that took I/O', async () => {
		const connection = {}
		const log: string[] = []
		const one = async (name: string, read: () => Promise<void>) => {
			await takeHandshakeTurn(connection)
			log.push(`${name} reads`)
			await read()
			await beginHandshake(connection)
			log.push(name)
			work(9)
		}

		const all = [one('fast', async () => {}), one('slow', pass), one('next', async () => {})]
		await Promise.all(all)
		// "slow" had to wait again
		expect(log).toEqual(['fast reads', 'slow reads', 'next reads', 'fast', 'next', 'slow'])
	})

	it('do not count any more after I/O, even if no other connection had a turn since', async () => {
		const connection = {}
		const counter = countPasses()
		const passes: number[] = []
		await takeHandshakeTurn(connection)
		await idle()
		await Promise.all(
			[beginHandshake(connection), takeHandshakeTurn({})].map(async turn => {
				await turn
				passes.push(counter.passes)
				work(9)
			})
		)
		counter.stop()
		expect(new Set(passes).size).toBe(2)
	})

	it('are good for four handshakes of a connection, also when they come one after the other', async () => {
		const connection = {}
		const counter = countPasses()
		const passes: number[] = []
		for (let i = 0; i < 6; i++) {
			await takeHandshakeTurn(connection)
			await beginHandshake(connection)
			passes.push(counter.passes)
			work(9)
		}

		counter.stop()
		expect(passes).toEqual([0, 0, 0, 0, 1, 1])
	})

	it.each([
		['at once', (begin: () => Promise<void>) => Promise.all(Array.from({ length: 6 }, begin))],
		[
			'one after the other',
			async (begin: () => Promise<void>) => {
				for (let i = 0; i < 6; i++) await begin()
			}
		]
	])('are good for four handshakes, also when only the first has asked before it reads: %s', async (_, all) => {
		const connection = {}
		const counter = countPasses()
		const passes: number[] = []
		await takeHandshakeTurn(connection)
		await all(async () => {
			await beginHandshake(connection)
			passes.push(counter.passes)
			work(9)
		})
		counter.stop()
		expect(passes).toEqual([0, 0, 0, 0, 1, 1])
	})
})

describe('messages that can start a session', () => {
	beforeEach(idle)
	afterEach(idle)

	const connections = Array.from({ length: 10 }, () => ({}))
	/** `count` messages at once. They read their records, wait for their turn and do `ms` of work. */
	const messages = (count: number, seen: { reading: number; most: number }, ms = 0) =>
		Array.from({ length: count }, (_, i) => {
			const connection = connections[i % connections.length]!
			return withHandshakeRoom(connection, async () => {
				seen.most = Math.max(seen.most, ++seen.reading)
				await undefined
				await beginHandshake(connection)
				seen.reading--
				work(ms)
				return i
			})
		})

	it('do not all keep their records in memory while they wait', async () => {
		const seen = { reading: 0, most: 0 }
		const results = await Promise.all(messages(300, seen, 1))
		expect(results).toEqual(Array.from({ length: 300 }, (_, i) => i))
		// and those that share a turn
		expect(seen.most).toBeLessThanOrEqual(64 + 4)
	})

	it('of one connection do not all keep them either when its store needs I/O', async () => {
		const connection = {}
		const seen = { reading: 0, most: 0 }
		const results = await Promise.all(
			Array.from({ length: 300 }, (_, i) =>
				withHandshakeRoom(connection, async () => {
					seen.most = Math.max(seen.most, ++seen.reading)
					await pass()
					await beginHandshake(connection)
					seen.reading--
					work(1)
					return i
				})
			)
		)
		expect(results).toEqual(Array.from({ length: 300 }, (_, i) => i))
		expect(seen.most).toBe(64)
	})

	it('read their records at once as long as there are few', async () => {
		const seen = { reading: 0, most: 0 }
		const all = messages(64, seen)
		expect(seen.reading).toBe(64)
		await Promise.all(all)
	})

	it('make room for others when they fail', async () => {
		const fail = () => withHandshakeRoom({}, () => Promise.reject(new Error('bad message')))
		const failed = await Promise.allSettled(Array.from({ length: 200 }, fail))
		expect(failed.every(({ status }) => status === 'rejected')).toBe(true)
		const seen = { reading: 0, most: 0 }
		const all = messages(64, seen)
		expect(seen.reading).toBe(64)
		await Promise.all(all)
	})

	it('go on when their connection ends, even if its store hangs', async () => {
		const connection = {}
		let answer!: () => void
		const store = new Promise<void>(resolve => (answer = resolve))
		let started = 0
		const hanging = Array.from({ length: 100 }, () =>
			withHandshakeRoom(connection, () => {
				started++
				return store
			})
		)
		await idle()
		expect(started).toBe(64)
		endHandshakeTurns(connection)
		await idle()
		expect(started).toBe(100)
		answer()
		await Promise.all(hanging)

		// and the next ones find room again
		resumeHandshakeTurns(connection)
		const seen = { reading: 0, most: 0 }
		await Promise.all(messages(100, seen))
		expect(seen.most).toBeLessThanOrEqual(64 + 4)
	})

	/** starts `count` messages, whose store hangs until `answer` */
	const hang = (connection: object, count: number) => {
		let answer!: () => void
		const store = new Promise<void>(resolve => (answer = resolve))
		const state = { started: 0, answer, done: Promise.resolve([] as void[]) }
		state.done = Promise.all(
			Array.from({ length: count }, () =>
				withHandshakeRoom(connection, () => {
					state.started++
					return store
				})
			)
		)
		return state
	}

	it('go on when other connections are done, also while the store of their own hangs', async () => {
		const busy = hang({}, 64)
		const connection = {}
		const hanging = hang(connection, 4)
		const next = hang(connection, 10)
		await idle()
		expect([busy.started, hanging.started, next.started]).toEqual([64, 4, 0])
		busy.answer()
		await busy.done
		await idle()
		expect(next.started).toBe(10)
		hanging.answer()
		next.answer()
		await Promise.all([hanging.done, next.done])
	})

	it('do not wait for those of a connection that is over', async () => {
		const connection = {}
		const old = hang(connection, 100)
		await idle()
		endHandshakeTurns(connection)
		resumeHandshakeTurns(connection)
		const next = hang(connection, 64)
		expect(next.started).toBe(64)
		// the old ones took nothing with them
		old.answer()
		await old.done
		const others = hang(connection, 10)
		await idle()
		expect(others.started).toBe(0)
		next.answer()
		others.answer()
		await Promise.all([next.done, others.done])
	})

	it('wait no longer than three seconds for a store that hangs', async () => {
		const busy = hang({}, 64)
		const connection = {}
		const hanging = hang(connection, 4)
		await idle()
		const next = hang(connection, 100)
		await new Promise(resolve => setTimeout(resolve, 2_000))
		expect(next.started).toBe(0)
		await new Promise(resolve => setTimeout(resolve, 1_500))
		// and not once more for every 64 of them
		expect(next.started).toBe(100)
		for (const { answer } of [busy, hanging, next]) answer()
		await Promise.all([busy.done, hanging.done, next.done])
		// and all places are free again, no more and no fewer
		const seen = { reading: 0, most: 0 }
		await Promise.all(messages(300, seen, 1))
		expect(seen.most).toBeGreaterThanOrEqual(64)
		expect(seen.most).toBeLessThanOrEqual(64 + 4)
	}, 10_000)

	it('count for three seconds at most, however late their turn comes', async () => {
		const busy = hang({}, 64)
		// two others are ahead, and take a second each
		const others = Array.from({ length: 2 }, async () => {
			await takeHandshakeTurn({})
			const until = Date.now() + 1_000
			while (Date.now() < until);
		})
		const late = Array.from({ length: 17 }, () => hang({}, 4))
		const own = hang({}, 5)
		await Promise.all(others)
		await idle()
		expect(own.started).toBe(4)
		await new Promise(resolve => setTimeout(resolve, 1_300))
		expect(own.started).toBe(5)
		const all = [busy, ...late, own]
		for (const { answer } of all) answer()
		await Promise.all(all.map(({ done }) => done))
	}, 10_000)

	it('count only once when their connection ends while its store hangs', async () => {
		const connection = {}
		const old = hang(connection, 100)
		endHandshakeTurns(connection)
		expect(old.started).toBe(64)
		await idle()
		expect(old.started).toBe(100)
		// until the time of those that hang is up
		await new Promise(resolve => setTimeout(resolve, 3_200))
		const next = hang({}, 64)
		expect(next.started).toBe(64)
		for (const { answer } of [old, next]) answer()
		await Promise.all([old.done, next.done])
	}, 10_000)

	it('go on one after the other while all others hang', async () => {
		const busy = hang({}, 64)
		const connection = {}
		let done = 0
		const all = Array.from({ length: 10 }, () => withHandshakeRoom(connection, async () => void done++))
		await idle()
		expect(done).toBe(10)
		busy.answer()
		await Promise.all([busy.done, ...all])
	})

	it('go on when another connection ends', async () => {
		const [ends, stays] = [{}, {}]
		const all = [hang(ends, 64), hang(stays, 4), hang(stays, 10)] as const
		await idle()
		expect(all[2].started).toBe(0)
		endHandshakeTurns(ends)
		await idle()
		expect(all[2].started).toBe(10)
		for (const { answer } of all) answer()
		await Promise.all(all.map(({ done }) => done))
	})

	it('do not wait when their connection is over', async () => {
		const connection = {}
		endHandshakeTurns(connection)
		const all = [hang({}, 64), hang(connection, 20)] as const
		await idle()
		expect(all[1].started).toBe(20)
		for (const { answer } of all) answer()
		await Promise.all(all.map(({ done }) => done))
	})

	it('of very many connections do not all keep their records in memory either', async () => {
		let [reading, most] = [0, 0]
		const four = () => {
			const connection = {}
			return Array.from({ length: 4 }, () =>
				withHandshakeRoom(connection, async () => {
					most = Math.max(most, ++reading)
					await undefined
					await beginHandshake(connection)
					reading--
					work(1)
				})
			)
		}

		await Promise.all(Array.from({ length: 100 }, four).flat())
		expect(most).toBeLessThanOrEqual(64 + 4)
	})

	it('make room only once when they finish after three seconds', async () => {
		const connection = {}
		const late = hang(connection, 4)
		await new Promise(resolve => setTimeout(resolve, 1_500))
		const rest = hang(connection, 60)
		await new Promise(resolve => setTimeout(resolve, 1_700))
		late.answer()
		await late.done
		// the 60 still count
		const next = hang({}, 10)
		await idle()
		expect(next.started).toBe(4)
		for (const { answer } of [rest, next]) answer()
		await Promise.all([rest.done, next.done])
	}, 10_000)

	it('do not all read their records when it is only their turn that comes late', async () => {
		const busy = hang({}, 64)
		const connection = {}
		let [reading, most] = [0, 0]
		const all = Array.from({ length: 200 }, () =>
			withHandshakeRoom(connection, async () => {
				most = Math.max(most, ++reading)
				await pass()
				await beginHandshake(connection)
				reading--
				work(9)
			})
		)
		// three others are ahead, and take longer than a store may hang
		const others = Array.from({ length: 3 }, async () => {
			await takeHandshakeTurn({})
			work(9)
			const until = Date.now() + 1_100
			while (Date.now() < until);
		})
		await Promise.all([...others, ...all])
		expect(most).toBeLessThanOrEqual(64 + 4)
		busy.answer()
		await busy.done
	}, 10_000)

	it('do not wait for other connections whose store hangs', async () => {
		let answer!: () => void
		const store = new Promise<void>(resolve => (answer = resolve))
		const hanging = Array.from({ length: 100 }, () => withHandshakeRoom({}, () => store))
		let finished = 0
		const others = messages(100, { reading: 0, most: 0 }).map(message => message.then(() => finished++))
		for (let i = 0; i < 20; i++) await pass()
		// long before the ones that hang stop counting
		expect(finished).toBe(100)
		await Promise.all(others)
		answer()
		await Promise.all(hanging)
	})
})
