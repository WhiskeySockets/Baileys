import { describe, expect, it, jest } from '@jest/globals'
import { makeKeyedMutex } from '../../Utils/make-mutex'

const deferred = () => {
	let resolve!: () => void
	const promise = new Promise<void>(r => {
		resolve = r
	})
	return { promise, resolve }
}

const tick = () => new Promise(r => setImmediate(r))

describe('makeKeyedMutex', () => {
	it('runs different keys concurrently and the same key in order', async () => {
		const m = makeKeyedMutex()
		const log: string[] = []
		const gate = deferred()
		const a1 = m.mutex('a', async () => {
			await gate.promise
			log.push('a1')
		})
		const a2 = m.mutex('a', () => log.push('a2'))
		const b1 = m.mutex('b', () => log.push('b1'))
		await b1
		expect(log).toEqual(['b1'])
		gate.resolve()
		await Promise.all([a1, a2])
		expect(log).toEqual(['b1', 'a1', 'a2'])
	})

	it('treats a call without a key as exclusive over every key (7.0.x behavior)', async () => {
		const emit = jest.spyOn(process, 'emitWarning').mockImplementation(() => {})
		try {
			const m = makeKeyedMutex()
			const log: string[] = []
			const gate = deferred()
			const a = m.mutex('a', async () => {
				await gate.promise
				log.push('a')
			})
			const exclusive = m.mutex(() => {
				log.push('exclusive')
				return 42
			})
			const b = m.mutex('b', () => log.push('b'))
			await tick()
			// `exclusive` waits for `a`; `b` arrived after `exclusive` and waits for it.
			expect(log).toEqual([])
			gate.resolve()
			expect(await exclusive).toBe(42)
			await Promise.all([a, b])
			expect(log).toEqual(['a', 'exclusive', 'b'])
		} finally {
			emit.mockRestore()
		}
	})

	it('exclusive(task) waits for every earlier key and holds later keys, without a warning', async () => {
		const emit = jest.spyOn(process, 'emitWarning').mockImplementation(() => {})
		try {
			const m = makeKeyedMutex()
			const log: string[] = []
			const gate = deferred()
			const a = m.mutex('a', async () => {
				await gate.promise
				log.push('a')
			})
			const exclusive = m.exclusive(() => {
				log.push('exclusive')
				return 42
			})
			const b = m.mutex('b', () => log.push('b'))
			await tick()
			expect(log).toEqual([])
			gate.resolve()
			expect(await exclusive).toBe(42)
			await Promise.all([a, b])
			expect(log).toEqual(['a', 'exclusive', 'b'])
			expect(emit).not.toHaveBeenCalled()
		} finally {
			emit.mockRestore()
		}
	})

	it('releases the lock when a task throws', async () => {
		const emit = jest.spyOn(process, 'emitWarning').mockImplementation(() => {})
		try {
			const m = makeKeyedMutex()
			await expect(
				m.mutex(() => {
					throw new Error('boom')
				})
			).rejects.toThrow('boom')
			await expect(m.mutex('a', () => 'ok')).resolves.toBe('ok')
			await expect(m.mutex('a', () => Promise.reject(new Error('x')))).rejects.toThrow('x')
			await expect(m.mutex(() => 'ok')).resolves.toBe('ok')
		} finally {
			emit.mockRestore()
		}
	})
})
