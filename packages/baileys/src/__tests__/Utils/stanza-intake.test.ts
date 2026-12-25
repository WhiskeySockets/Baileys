import { describe, expect, it, jest } from '@jest/globals'
import { AsyncLocalStorage } from 'node:async_hooks'
import { setImmediate } from 'node:timers'
import { setTimeout as sleep } from 'node:timers/promises'
import { makeStanzaIntake, makeTurns } from '../../Utils/stanza-intake'
import type { BinaryNode } from '../../WABinary'

const nextPass = () => new Promise<void>(resolve => setImmediate(resolve))
const passes = async (count: number) => {
	while (count--) await nextPass()
}

const list = (members: number, id = ''): BinaryNode => ({
	tag: 'notification',
	attrs: { type: 'w:gp2', id },
	content: [
		{ tag: 'add', attrs: {}, content: Array.from({ length: members }, () => ({ tag: 'participant', attrs: {} })) }
	]
})
const message = (id: string): BinaryNode => ({ tag: 'message', attrs: { id } })

describe('makeTurns', () => {
	const setup = (...args: Parameters<typeof makeTurns>) => {
		const turns = makeTurns(...args)
		const started: string[] = []
		return {
			started,
			add: (name: string, members: number) => {
				const start = () => void started.push(name)
				const cancel = turns(members, start)
				if (!cancel) start()
				return cancel
			}
		}
	}

	it('starts at once if nobody else is there, then every fourth pass, in order', async () => {
		const { started, add } = setup()
		for (const name of ['a', 'b', 'c']) add(name, 1_000)
		expect(started).toEqual(['a'])
		await passes(3)
		expect(started).toEqual(['a'])
		await nextPass()
		expect(started).toEqual(['a', 'b'])
		await passes(4)
		expect(started).toEqual(['a', 'b', 'c'])
	})

	it('gives small ones a turn together, without letting them overtake', async () => {
		const { started, add } = setup()
		add('a', 100)
		add('b', 156)
		add('c', 200)
		add('d', 1)
		add('e', 56)
		expect(started).toEqual(['a', 'b'])
		await passes(4)
		expect(started).toEqual(['a', 'b', 'c', 'd'])
		await passes(4)
		expect(started).toEqual(['a', 'b', 'c', 'd', 'e'])
	})

	it('skips the ones that stop waiting', async () => {
		const { started, add } = setup()
		add('a', 256)
		add('b', 256)!()
		add('c', 256)
		await passes(4)
		expect(started).toEqual(['a', 'c'])
	})

	it('starts all of them if the next pass can not be scheduled', async () => {
		let works = true
		const { started, add } = setup(run => {
			if (!works) throw new Error('no timers')
			setImmediate(run)
		})
		for (const name of ['a', 'b', 'c']) add(name, 256)
		works = false
		await nextPass()
		expect(started).toEqual(['a', 'b', 'c'])
		add('d', 256)
		add('e', 256)
		expect(started).toEqual(['a', 'b', 'c', 'd', 'e'])
	})

	it('goes on while the timers are faked', async () => {
		jest.useFakeTimers()
		try {
			const { started, add } = setup()
			add('a', 256)
			add('b', 256)
			await passes(4)
			expect(started).toEqual(['a', 'b'])
		} finally {
			jest.useRealTimers()
		}
	})
})

describe('makeStanzaIntake', () => {
	const setup = (turns: ReturnType<typeof makeTurns> = makeTurns()) => {
		const handled: string[] = []
		const intake = makeStanzaIntake(({ tag, attrs }) => {
			handled.push(attrs.id!)
			if (tag === 'stream:error') intake.close()
		}, turns)
		return { intake, handled, turns }
	}

	it('handles everything in the pass it arrives if nobody else has a large list', () => {
		const { intake, handled } = setup()
		intake.receive(message('1'))
		intake.receive(list(5_000, '2'))
		expect(handled).toEqual(['1', '2'])
	})

	it('holds what is behind a large list, but not other connections or small lists', async () => {
		const busy = setup()
		const { intake, handled } = setup(busy.turns)
		busy.intake.receive(list(256, 'x'))
		intake.receive(list(15, '1'))
		intake.receive(list(16, '2'))
		intake.receive(message('3'))
		busy.intake.receive(message('y'))
		await nextPass()
		expect([handled, busy.handled]).toEqual([['1'], ['x', 'y']])
		await passes(3)
		expect(handled).toEqual(['1', '2'])
		await nextPass()
		expect(handled).toEqual(['1', '2', '3'])
	})

	it('counts the members of all groups in a reply', async () => {
		const busy = setup()
		const { intake, handled } = setup(busy.turns)
		busy.intake.receive(list(256))
		const group = { tag: 'group', attrs: {}, content: (list(8).content as BinaryNode[])[0]!.content }
		const reply = (from: string) => ({
			tag: 'iq',
			attrs: { id: from, from },
			content: [{ tag: 'groups', attrs: {}, content: [group, group] }]
		})
		intake.receive(reply('s.whatsapp.net'))
		intake.receive(reply('@g.us'))
		expect(handled).toEqual(['s.whatsapp.net'])
		await passes(4)
		expect(handled).toEqual(['s.whatsapp.net', '@g.us'])
	})

	/** a socket whose lists wait until the test starts them */
	const setupWaiting = () => {
		let start: (() => void) | undefined
		const socket = setup((_, run) => {
			start = run
			return () => (start = undefined)
		})
		return { ...socket, start: () => start!() }
	}

	it('counts people who ask to join', () => {
		const { intake, handled } = setupWaiting()
		const requested = Array.from({ length: 16 }, () => ({ tag: 'requested_user', attrs: {} }))
		intake.receive({ tag: 'notification', attrs: { type: 'w:gp2', id: '1' }, content: requested })
		expect(handled).toEqual([])
	})

	it('hands over the reason for a close at once and drops what waits', async () => {
		const { intake, handled, start } = setupWaiting()
		for (const stanza of [list(256, '1'), message('2'), message('3')]) intake.receive(stanza)
		start()
		intake.receive({ tag: 'stream:error', attrs: { id: '4' } })
		intake.receive(message('5'))
		expect(handled).toEqual(['1', '4'])
		await passes(8)
		expect(handled).toEqual(['1', '4'])
	})

	it('keeps the distance to a list, up to 50 ms', async () => {
		const times: number[] = []
		let waiting: (() => void) | undefined
		const timed = makeStanzaIntake(
			() => void times.push(performance.now()),
			(_: number, run: () => void) => {
				waiting = run
				return () => {}
			}
		)
		timed.receive(list(256))
		await sleep(20)
		timed.receive(message('20 ms later'))
		await sleep(130)
		timed.receive(message('150 ms later'))
		timed.receive(message('right after it'))
		waiting!()
		while (times.length < 4) await nextPass()
		const [first, ...others] = times.map(time => time - times[0]!)
		expect(first).toBe(0)
		expect(others[0]).toBeGreaterThanOrEqual(19)
		expect(others[1]).toBeGreaterThanOrEqual(50)
		expect(others[1]).toBeLessThan(150)
	})

	it('keeps that distance for what arrives after the queue is empty', async () => {
		const { intake, handled, start } = setupWaiting()
		intake.receive(list(256, '1'))
		await sleep(60)
		start()
		await passes(2)
		intake.receive(message('2'))
		expect(handled).toEqual(['1'])
		await sleep(60)
		expect(handled).toEqual(['1', '2'])
		intake.receive(message('3'))
		expect(handled).toEqual(['1', '2', '3'])
	})

	it.each([1, 2, 3])('catches up while messages keep coming (seed %i)', async seed => {
		const { intake, handled, start } = setupWaiting()
		let sent = 0
		const send = () => intake.receive(message(String(++sent)))
		const random = (max: number) => {
			seed = (seed * 48_271) % 2_147_483_647
			return seed % max
		}

		const steady = async (ms: number) => {
			for (const end = performance.now() + ms; performance.now() < end; ) {
				await sleep(random(4))
				send()
			}
		}

		intake.receive(list(256, 'list'))
		await steady(150)
		expect(handled).toEqual([])
		start()
		await steady(60)
		// in a busy process, several arrive in each pass
		for (let pass = 0; pass < 50; pass++) {
			for (let count = random(8); count; count--) send()
			await nextPass()
		}

		send()
		// the newest one did not have to wait
		expect(handled).toEqual(['list', ...Array.from({ length: sent }, (_, i) => String(i + 1))])
	})

	it('stays close behind when many arrive in each pass', async () => {
		const { intake, handled, start } = setupWaiting()
		let sent = 0
		const send = (count: number) => {
			while (count--) intake.receive(message(String(++sent)))
		}

		intake.receive(list(256, 'list'))
		send(300)
		start()
		// The process is busy until the distance to the list is over, so all of them still wait then.
		for (const end = performance.now() + 60; performance.now() < end; );
		for (let pass = 0; pass < 25; pass++) {
			send(40)
			await nextPass()
		}

		expect(sent + 1 - handled.length).toBeLessThanOrEqual(80)
		await passes(8)
		expect(handled).toEqual(['list', ...Array.from({ length: sent }, (_, i) => String(i + 1))])
	})

	it('does not pile up more than 1,000 stanzas', async () => {
		const { intake, handled } = setupWaiting()
		const ids = Array.from({ length: 1_200 }, (_, i) => String(i))
		for (const id of ids.slice(0, 1_000)) intake.receive(id === '0' || id === '500' ? list(256, id) : message(id))
		await passes(8)
		expect(handled).toEqual([])
		for (const id of ids.slice(1_000)) intake.receive(message(id))
		await passes(8)
		expect(handled).toEqual(ids)
		// from here on, lists wait again
		await sleep(60)
		intake.receive(list(256, 'next'))
		expect(handled).toEqual(ids)
	})

	it('handles each stanza in the async context it arrived in', async () => {
		const context = new AsyncLocalStorage<string>()
		const seen: string[] = []
		const turns = makeTurns()
		const socket = (name: string) =>
			makeStanzaIntake(({ attrs }) => void seen.push(`${name} ${attrs.id} in ${context.getStore()}`), turns)
		const [a, b] = [socket('a'), socket('b')]
		context.run('A', () => a.receive(list(256, '1')))
		context.run('B', () => {
			b.receive(list(256, '1'))
			b.receive(message('2'))
		})
		context.run('C', () => b.receive(message('3')))
		while (seen.length < 4) await nextPass()
		expect(seen).toEqual(['a 1 in A', 'b 1 in B', 'b 2 in B', 'b 3 in C'])
	})

	it('drops what is held on close, and what comes after it on that connection', async () => {
		const busy = setup()
		const { intake, handled } = setup(busy.turns)
		busy.intake.receive(list(256))
		intake.receive(list(256, '1'))
		intake.close()
		intake.receive(message('2'))
		await passes(8)
		expect(handled).toEqual([])
		intake.open()
		intake.receive(message('3'))
		expect(handled).toEqual(['3'])
	})

	// the reference is a socket that handles each stanza as it arrives
	it.each(Array.from({ length: 50 }, (_, seed) => seed + 1))(
		'keeps the order in random schedules (seed %i)',
		async seed => {
			const random = (max: number) => {
				seed = (seed * 48_271) % 2_147_483_647
				return seed % max
			}

			const turns = makeTurns()
			const sockets = Array.from({ length: 5 }, () => ({
				...setup(turns),
				/** what arrived on each connection, and where in `handled` it begins */
				connections: [{ arrived: [] as string[], from: 0 }]
			}))
			let ids = 0
			for (let step = 0; step < 300; step++) {
				const { intake, handled, connections } = sockets[random(5)]!
				const action = random(20)
				if (action === 0) {
					intake.close()
					intake.open()
					connections.push({ arrived: [], from: handled.length })
				} else if (action < 5) {
					await nextPass()
				} else {
					const id = String(ids++)
					connections.at(-1)!.arrived.push(id)
					intake.receive(action < 11 ? list(random(400), id) : message(id))
				}
			}

			const isDone = () =>
				sockets.every(({ handled, connections }) => {
					const { arrived, from } = connections.at(-1)!
					return handled.length - from === arrived.length
				})
			for (let i = 0; i < 100_000 && !isDone(); i++) await nextPass()
			for (const { handled, connections } of sockets) {
				connections.forEach(({ arrived, from }, i) => {
					const next = connections[i + 1]
					const got = handled.slice(from, next?.from)
					// a closed connection loses its end, never something in the middle
					expect(got).toEqual(next ? arrived.slice(0, got.length) : arrived)
				})
			}
		}
	)
})
