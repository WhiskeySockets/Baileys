import { AsyncLocalStorage } from 'async_hooks'

/** How often it looks whether the process stood still. It sees each pause of 2 seconds or more, and some shorter ones */
const LOOK_MS = 1_000

let watchers = 0
let timer: NodeJS.Timeout | undefined
let lookedAt = 0
let pausedAt = 0
/** Runs a function outside of what the first socket was created in, which the timer would otherwise keep in memory */
const runDetached = AsyncLocalStorage.snapshot()

const look = () => {
	if (Date.now() - lookedAt > 2 * LOOK_MS) pausedAt = Date.now()
	lookedAt = Date.now()
}

/** Notices when the process is blocked or asleep, with one timer for all sockets, until the returned function is called */
export const watchPauses = () => {
	if (!watchers++) {
		pausedAt = 0
		lookedAt = Date.now()
		timer = runDetached(() => setInterval(look, LOOK_MS))
		timer.unref?.()
	}

	return () => {
		if (--watchers) return
		clearInterval(timer)
		timer = undefined
	}
}

/** Whether a pause ended after this time. Counts one that ends right now, before its timer has run */
export const hasPausedSince = (date: number) => pausedAt > date || Date.now() - lookedAt > 2 * LOOK_MS
