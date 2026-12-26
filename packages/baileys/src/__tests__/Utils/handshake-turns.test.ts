import { beginHandshake, endHandshakeTurns, resumeHandshakeTurns, takeHandshakeTurn } from '../../Utils/handshake-turns'

const pass = () => new Promise<void>(resolve => setImmediate(resolve))
const idle = async () => {
	for (let i = 0; i < 3; i++) await pass()
}

const work = (ms: number) => {
	const until = performance.now() + ms
	while (performance.now() < until);
}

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
		expect(Math.max(...inPass.values())).toBeLessThanOrEqual(3)
		expect(inPass.size).toBeGreaterThanOrEqual(10)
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
		// each round has one of the large group
		expect(log.filter(name => name === 'large').length).toBeLessThanOrEqual(4)
		expect(log.filter(name => name !== 'large')).toEqual(['a', 'b', 'c', 'a', 'b', 'c'])
		await large
		expect(log).toHaveLength(206)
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
		const others = handshakes({}, 5, { ms: 9, name: 'other', log })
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
		// "slow" had to wait again, behind "next"
		expect(log).toEqual(['fast reads', 'fast', 'slow reads', 'next reads', 'next', 'slow'])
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

	it('are good for one handshake', async () => {
		const connection = {}
		const counter = countPasses()
		const passes: number[] = []
		await takeHandshakeTurn(connection)
		await Promise.all(
			Array.from({ length: 3 }, async () => {
				await beginHandshake(connection)
				passes.push(counter.passes)
				work(9)
			})
		)
		counter.stop()
		expect(new Set(passes).size).toBe(3)
	})
})
