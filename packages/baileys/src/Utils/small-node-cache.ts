import NodeCache from '@cacheable/node-cache'

type Memory = { clone(value: unknown): unknown }
type MemoryClass = new () => Memory

const isMemory = (value: unknown): value is Memory =>
	typeof value === 'object' && value !== null && typeof (value as Partial<Memory>).clone === 'function'

/** The last class that could be made again without arguments, so that it is only tried once */
let knownClass: unknown

const canMake = (Class: unknown): Class is MemoryClass => {
	if (typeof Class !== 'function') return false
	if (Class === knownClass) return true
	try {
		if (!isMemory(new (Class as MemoryClass)())) return false
	} catch {
		return false
	}

	knownClass = Class
	return true
}

/**
 * Every `NodeCache` holds a second, empty cache of about 16 maps, which it only uses to clone values. This lets go of
 * it, and makes it again when something asks for it, as an app can still turn cloning on in `options`.
 *
 * It is a private field of the package. When it is missing or looks different, the cache stays as it is.
 */
export const releaseCloneMemory = (cache: object) => {
	const field = Object.getOwnPropertyDescriptor(cache, '_cacheable')
	if (!field?.configurable || !field.writable || !isMemory(field.value)) return

	const Class: unknown = field.value.constructor
	if (!canMake(Class)) return

	let memory: unknown
	Object.defineProperty(cache, '_cacheable', {
		get: () => (memory ??= new Class()),
		set: value => {
			memory = value
		},
		enumerable: field.enumerable,
		configurable: true
	})
}

/**
 * Makes a `NodeCache` that returns its values without cloning them, and takes less memory while it is empty.
 *
 * @param stdTTL - how long an entry is kept, in seconds
 */
export const makeSmallNodeCache = <T>(stdTTL: number) => {
	const cache = new NodeCache<T>({ stdTTL, useClones: false })
	releaseCloneMemory(cache)
	return cache
}
