import { LiveMap } from './live-map'

export const makeMutex = () => {
	/** done when the latest call is; unset while nobody holds or waits for the lock */
	let tail: Promise<void> | undefined

	return {
		async mutex<T>(code: () => Promise<T> | T): Promise<T> {
			const previous = tail
			let release!: () => void
			const own = new Promise<void>(resolve => {
				release = resolve
			})
			// taken before `code` starts, so a call from inside it waits too
			tail = own

			try {
				await previous
				return await code()
			} finally {
				if (tail === own) tail = undefined
				release()
			}
		}
	}
}

export type Mutex = ReturnType<typeof makeMutex>

export type KeyedMutex = {
	/** Run `task` after earlier tasks with the same key, and after any earlier unkeyed call. */
	mutex<T>(key: string, task: () => Promise<T> | T): Promise<T>
	/**
	 * @deprecated Pass a key, or use `exclusive(task)` for work that must wait for every key,
	 * the single-lock behavior these mutexes had before 7.1.0.
	 */
	mutex<T>(task: () => Promise<T> | T): Promise<T>
	/**
	 * Run `task` after every earlier task, keyed or not; tasks that arrive later wait for it.
	 * Use it to drain in-flight work, e.g. flushing buffered events before a socket ends.
	 */
	exclusive<T>(task: () => Promise<T> | T): Promise<T>
}

/** A keyed mutex that can also take several keys at once, for the lock manager */
export type MultiKeyMutex = KeyedMutex & {
	/** whether a task with this key would start right away */
	isFree(key: string): boolean
	/**
	 * Runs `task` with all these keys at once. Only call it when all are free, with no `await` in between. Later tasks
	 * with any of the keys wait for it as for any other.
	 */
	withFreeKeys<T>(keys: readonly string[], task: () => Promise<T> | T): Promise<T>
}

let warnedUnkeyed = false

export const makeMultiKeyMutex = (): MultiKeyMutex => {
	const tails = new LiveMap<string, Promise<void>>()
	// Tail of the latest unkeyed call; keyed calls that arrive after it wait for it.
	let exclusiveTail: Promise<void> | undefined

	const runKeyed = async <T>(key: string, task: () => Promise<T> | T): Promise<T> => {
		const previous = tails.get(key)
		const gate = exclusiveTail
		let release!: () => void
		const tail = new Promise<void>(resolve => {
			release = resolve
		})
		tails.set(key, tail)

		try {
			await previous
			await gate
			return await task()
		} finally {
			// Keep a later caller's tail so new arrivals queue behind it.
			if (tails.get(key) === tail) tails.delete(key)
			release()
		}
	}

	const withFreeKeys = async <T>(keys: readonly string[], task: () => Promise<T> | T): Promise<T> => {
		let release!: () => void
		const tail = new Promise<void>(resolve => {
			release = resolve
		})
		for (const key of keys) tails.set(key, tail)

		try {
			return await task()
		} finally {
			for (const key of keys) {
				if (tails.get(key) === tail) tails.delete(key)
			}

			release()
		}
	}

	const runExclusive = async <T>(task: () => Promise<T> | T): Promise<T> => {
		// Everything that arrived before this call, keyed or not.
		const earlier = [...tails.values(), exclusiveTail]
		let release!: () => void
		const tail = new Promise<void>(resolve => {
			release = resolve
		})
		exclusiveTail = tail

		try {
			await Promise.all(earlier)
			return await task()
		} finally {
			if (exclusiveTail === tail) exclusiveTail = undefined
			release()
		}
	}

	return {
		mutex<T>(keyOrTask: string | (() => Promise<T> | T), task?: () => Promise<T> | T): Promise<T> {
			if (typeof keyOrTask === 'function') {
				if (!warnedUnkeyed) {
					warnedUnkeyed = true
					process.emitWarning(
						'Calling a keyed mutex (sock.messageMutex, receiptMutex, appStatePatchMutex) without a key is deprecated. It now locks every key at once; pass a key, e.g. mutex(jid, task), or use exclusive(task) to wait for every key.',
						{ type: 'DeprecationWarning', code: 'BAILEYS_UNKEYED_MUTEX' }
					)
				}

				return runExclusive(keyOrTask)
			}

			return runKeyed(keyOrTask, task!)
		},
		exclusive: runExclusive,
		isFree: (key: string) => !exclusiveTail && !tails.has(key),
		withFreeKeys
	}
}

export const makeKeyedMutex = (): KeyedMutex => makeMultiKeyMutex()
