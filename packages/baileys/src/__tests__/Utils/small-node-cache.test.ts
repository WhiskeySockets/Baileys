import NodeCache from '@cacheable/node-cache'
import { afterEach, describe, expect, it, jest } from '@jest/globals'
import { makeSmallNodeCache, releaseCloneMemory } from '../../Utils/small-node-cache'

type Inner = { _cacheable: { constructor: unknown } }

const caches: NodeCache<unknown>[] = []
const make = () => {
	const cache = makeSmallNodeCache<unknown>(60)
	caches.push(cache)
	return cache
}

afterEach(() => {
	for (const cache of caches.splice(0)) cache.close()
	jest.useRealTimers()
})

describe('makeSmallNodeCache', () => {
	it('is a NodeCache that keeps values as they are', () => {
		const cache = make()
		const value = { a: 1 }
		expect(cache).toBeInstanceOf(NodeCache)
		expect(Object.keys(cache)).toEqual(Object.keys(new NodeCache({ checkperiod: 0 })))
		expect(cache.mset([{ key: 'a', value }])).toBe(true)
		expect(cache.get('a')).toBe(value)
		expect(cache.mget(['a', 'b'])).toEqual({ a: value })
		expect(cache.keys()).toEqual(['a'])
		expect(cache.take('a')).toBe(value)
		expect(cache.getStats()).toMatchObject({ keys: 0, hits: 3, misses: 1 })
	})

	it('can still clone when an app turns that on', () => {
		const cache = make()
		const value = { a: 1 }
		cache.set('a', value)
		cache.options.useClones = true
		expect(cache.get('a')).toEqual(value)
		expect(cache.get('a')).not.toBe(value)
	})

	it('holds the memory for clones only once it is used, one for each cache', () => {
		const [a, b] = [make(), make()] as unknown as [Inner, Inner]
		expect(Object.getOwnPropertyDescriptor(a, '_cacheable')?.get).toBeDefined()
		expect(a._cacheable).toBe(a._cacheable)
		expect(a._cacheable).not.toBe(b._cacheable)
		expect(a._cacheable.constructor).toBe(
			(new NodeCache({ checkperiod: 0 }) as unknown as Inner)._cacheable.constructor
		)
	})

	it('forgets entries after their time and stops its timer when it closes', () => {
		jest.useFakeTimers()
		const cache = make()
		cache.set('a', 1)
		jest.advanceTimersByTime(59_000)
		expect(cache.get('a')).toBe(1)
		jest.advanceTimersByTime(2_000)
		expect(cache.get('a')).toBeUndefined()
		expect(cache.getIntervalId()).not.toBe(0)
		cache.close()
		expect(cache.getIntervalId()).toBe(0)
	})
})

describe('releaseCloneMemory', () => {
	class Memory {
		clone(value: unknown) {
			return value
		}
	}

	class NeedsOptions extends Memory {
		constructor(options: { size: number }) {
			super()
			if (!options.size) throw new Error('no size')
		}
	}

	const withGetter = Object.defineProperty({}, '_cacheable', { get: () => new Memory(), configurable: true })
	const locked = Object.defineProperty({}, '_cacheable', { value: new Memory() })

	it.each<[string, object]>([
		['is missing', {}],
		['is undefined', { _cacheable: undefined }],
		['is null', { _cacheable: null }],
		['is not an object', { _cacheable: 5 }],
		['is a function', { _cacheable: () => {} }],
		['cannot clone', { _cacheable: new Map() }],
		['has no class', { _cacheable: Object.assign(Object.create(null), { clone: () => {} }) }],
		['is a plain object', { _cacheable: { clone: () => {} } }],
		['has a class that needs arguments', { _cacheable: new NeedsOptions({ size: 1 }) }],
		['is a getter', withGetter],
		['cannot be changed', locked],
		['is on a frozen cache', Object.freeze({ _cacheable: new Memory() })],
		['is only on the prototype', Object.create({ _cacheable: new Memory() })]
	])('leaves the cache alone when the field %s', (_, cache) => {
		const before = Object.getOwnPropertyDescriptors(cache)
		expect(() => releaseCloneMemory(cache)).not.toThrow()
		expect(Object.getOwnPropertyDescriptors(cache)).toEqual(before)
	})

	it('leaves a field without a class alone before any class is known', async () => {
		jest.resetModules()
		const fresh = await import('../../Utils/small-node-cache')
		expect(fresh.releaseCloneMemory).not.toBe(releaseCloneMemory)
		const memory = Object.assign(Object.create(null), { clone: () => {} })
		const cache = { _cacheable: memory }
		fresh.releaseCloneMemory(cache)
		expect(Object.getOwnPropertyDescriptor(cache, '_cacheable')?.value).toBe(memory)
	})

	it('lets the package replace the field', () => {
		const cache = { _cacheable: new Memory() }
		releaseCloneMemory(cache)
		const own = new Memory()
		cache._cacheable = own
		expect(cache._cacheable).toBe(own)
	})
})
