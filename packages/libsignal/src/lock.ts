import { ProtocolAddress } from 'baileys-core'
import type { SignalAddress } from './address.js'
import type { RecordRef, SignalWrites } from './store.js'

type Lockable = {
	transaction?<T>(records: readonly RecordRef[], work: () => Promise<T>): Promise<T>
}

const queues = new Map<string, Promise<void>>()

/** Runs `work` after every earlier job on `key` in this process settles. */
const serialize = async <T>(key: string, work: () => Promise<T>): Promise<T> => {
	const previous = queues.get(key) ?? Promise.resolve()
	let release!: () => void
	const gate = new Promise<void>(resolve => (release = resolve))
	const tail = previous.then(() => gate)
	queues.set(key, tail)
	await previous
	try {
		return await work()
	} finally {
		release()
		if (queues.get(key) === tail) queues.delete(key)
	}
}

/**
 * The store's own transaction when it has one, otherwise an in-process queue
 * on the first record, which every operation on the same row names first.
 */
export const withLock = <T>(store: Lockable, records: readonly RecordRef[], work: () => Promise<T>): Promise<T> => {
	if (store.transaction) return store.transaction(records, work)
	const [first] = records
	return first ? serialize(`${first.type}\u0000${first.id}`, work) : work()
}

type Freeable = { free(): void }

/** Objects of the core live in WASM memory and must be freed. */
export const using = async <R extends Freeable, T>(handle: R, work: (handle: R) => T | Promise<T>): Promise<T> => {
	let result: T
	try {
		result = await work(handle)
	} catch (error) {
		try {
			handle.free()
		} catch {
			// A panic in the core leaves the handle borrowed. What failed matters more than these few bytes.
		}

		throw error
	}

	handle.free()
	return result
}

export const withCoreAddress = <T>(address: SignalAddress, work: (handle: ProtocolAddress) => Promise<T>): Promise<T> =>
	using(new ProtocolAddress(address.name, address.deviceId), work)

export const hasWrites = (writes: SignalWrites): boolean =>
	Object.values(writes).some(group => group && Object.keys(group).length > 0)
