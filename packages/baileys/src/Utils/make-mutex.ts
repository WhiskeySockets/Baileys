import { Mutex as AsyncMutex } from 'async-mutex'

export const makeMutex = () => {
	const mutex = new AsyncMutex()

	return {
		mutex<T>(code: () => Promise<T> | T): Promise<T> {
			return mutex.runExclusive(code)
		}
	}
}

export type Mutex = ReturnType<typeof makeMutex>

export const makeKeyedMutex = () => {
	const tails = new Map<string, Promise<void>>()

	return {
		async mutex<T>(key: string, task: () => Promise<T> | T): Promise<T> {
			const previous = tails.get(key)
			let release!: () => void
			const tail = new Promise<void>(resolve => {
				release = resolve
			})
			tails.set(key, tail)

			try {
				await previous
				return await task()
			} finally {
				// Keep a later caller's tail so new arrivals queue behind it.
				if (tails.get(key) === tail) tails.delete(key)
				release()
			}
		}
	}
}

export type KeyedMutex = ReturnType<typeof makeKeyedMutex>
