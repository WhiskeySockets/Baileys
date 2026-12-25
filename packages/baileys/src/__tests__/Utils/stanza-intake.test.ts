import { describe, expect, it, jest } from '@jest/globals'
import { setImmediate } from 'node:timers'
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
	const setup = (turns = makeTurns()) => {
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

	it('does not hold anything that is decoded after the close', async () => {
		const busy = setup()
		const { intake, handled } = setup(busy.turns)
		busy.intake.receive(list(256))
		intake.close()
		intake.receive(list(256, '1'))
		expect(handled).toEqual(['1'])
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

	it('hands over the reason for a close with everything before it, and nothing after it', async () => {
		const busy = setup()
		const { intake, handled } = setup(busy.turns)
		busy.intake.receive(list(256))
		for (const stanza of [list(256, '1'), message('2'), list(256, '3')]) intake.receive(stanza)
		intake.receive({ tag: 'stream:error', attrs: { id: '4' } })
		intake.receive(message('5'))
		await Promise.resolve().then(nextPass)
		expect(handled).toEqual(['1', '2', '3', '4'])
	})

	it('hands over that reason at once while it catches up', async () => {
		const busy = setup()
		const { intake, handled } = setup(busy.turns)
		busy.intake.receive(list(256))
		for (const stanza of [list(256, '1'), message('2'), message('3')]) intake.receive(stanza)
		while (!handled.length) await nextPass()
		intake.receive({ tag: 'stream:error', attrs: { id: '4' } })
		for (let i = 0; i < 20; i++) await Promise.resolve()
		expect(handled).toEqual(['1', '2', '3', '4'])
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

			await passes(8 * 300)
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
