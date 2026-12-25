import { describe, expect, it, jest } from '@jest/globals'
import type { LIDMapping } from '../../Types'
import { makeMemberLists, makeStartQueue } from '../../Utils/member-lists'

const nextPass = (() => {
	const pass = setImmediate
	return () => new Promise<void>(resolve => pass(resolve))
})()

describe('makeStartQueue', () => {
	const setup = () => {
		const mayStart = makeStartQueue()
		const { signal } = new AbortController()
		const started: string[] = []
		const list = (name: string, members: number, urgent = false) =>
			mayStart(members, urgent, signal).then(() => void started.push(name))
		return { mayStart, started, list }
	}

	it('starts one list every few passes of the event loop, the first right away', async () => {
		const { started, list } = setup()
		const all = Promise.all(['a', 'b', 'c'].map(name => list(name, 1)))
		await Promise.resolve()
		await Promise.resolve()
		expect(started).toEqual(['a'])
		// messages get the passes in between
		const passes: number[] = []
		for (let pass = 1; started.length < 3 && pass < 100; pass++) {
			const before = started.length
			await nextPass()
			if (started.length > before) passes.push(pass)
			expect(started.length - before).toBeLessThanOrEqual(1)
		}

		expect(passes[1]! - passes[0]!).toBe(4)
		await all
		expect(started).toEqual(['a', 'b', 'c'])
	})

	it('gives urgent lists every second start, the shortest first', async () => {
		const { started, list } = setup()
		await Promise.all([
			list('first', 1),
			list('normal-1', 1),
			list('normal-2', 1),
			list('long', 1_000, true),
			list('short', 10, true)
		])
		expect(started).toEqual(['first', 'short', 'normal-1', 'long', 'normal-2'])
	})

	it('starts a long urgent list while short ones keep coming', async () => {
		const { started, list } = setup()
		const all = [list('first', 1), list('long', 1_024, true)]
		for (let i = 0; i < 20; i++) {
			all.push(list('short', 1, true), list('short', 1, true))
			for (let j = 0; j < 4; j++) await nextPass()
		}

		expect(started.indexOf('long')).toBeGreaterThan(0)
		expect(started.indexOf('long')).toBeLessThanOrEqual(4)
		await Promise.all(all)
	})

	it('lets go of lists whose connection closes, and starts the others', async () => {
		const { mayStart, started, list } = setup()
		const closing = new AbortController()
		const first = list('first', 1)
		const dropped = [mayStart(1, false, closing.signal), mayStart(1, true, closing.signal)]
		const last = list('last', 1)
		closing.abort(new Error('closed'))
		for (const waiting of dropped) await expect(waiting).rejects.toThrow('closed')
		await Promise.all([first, last])
		expect(started).toEqual(['first', 'last'])
		await expect(mayStart(1, false, closing.signal)).rejects.toThrow('closed')
	})

	it('goes on while the timers are faked', async () => {
		const { started, list } = setup()
		jest.useFakeTimers()
		try {
			const all = [list('a', 1), list('b', 1)]
			for (let i = 0; i < 10; i++) await nextPass()
			expect(started).toEqual(['a', 'b'])
			await Promise.all(all)
		} finally {
			jest.useRealTimers()
		}
	})
})

describe('makeMemberLists', () => {
	const pair = (pn: number, lid: number): LIDMapping => ({ lid: `${lid}@lid`, pn: `${pn}@s.whatsapp.net` })

	it('leaves out only what the newest pairs contradict', async () => {
		const saved: LIDMapping[][] = []
		const lists = makeMemberLists(async pairs => void saved.push(pairs))
		const waiting = [lists.save([pair(1, 1)], [1], false)]
		waiting.push(lists.save([pair(111, 900), pair(112, 901), pair(113, 903), pair(114, 904)], [4], false))
		// the first of these two doesn't count any more, so 901 is free
		lists.learned([pair(111, 901), pair(111, 902)])
		lists.saved(pair(115, 903))
		await Promise.all(waiting)
		expect(saved).toEqual([[pair(1, 1)], [pair(112, 901), pair(114, 904)]])
	})

	it('does not go on with a list whose connection closed while it was saved', async () => {
		const saves: LIDMapping[][] = []
		let finish!: () => void
		const lists = makeMemberLists(pairs => {
			saves.push(pairs)
			return new Promise(resolve => (finish = resolve))
		})
		const list = lists.save(
			[...Array(257).keys()].map(i => pair(i, i)),
			[1, 256],
			false
		)
		for (let i = 0; i < 100 && !saves.length; i++) await nextPass()
		lists.close()
		lists.open()
		finish()
		await expect(list).rejects.toMatchObject({ output: { statusCode: 428 } })
		expect(saves).toEqual([[pair(0, 0)]])
	})
})
