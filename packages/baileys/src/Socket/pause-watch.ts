/** How often it looks whether the process stood still. A pause is noticed when it is at least this long */
const LOOK_MS = 1_000

let watchers = 0
let timer: NodeJS.Timeout
let lookedAt = 0
let pausedAt = 0

const look = () => {
	if (Date.now() - lookedAt > 2 * LOOK_MS) pausedAt = Date.now()
	lookedAt = Date.now()
}

/** Notices when the process is blocked or asleep, with one timer for all sockets, until the returned function is called */
export const watchPauses = () => {
	if (!watchers++) {
		pausedAt = 0
		lookedAt = Date.now()
		timer = setInterval(look, LOOK_MS)
		timer.unref?.()
	}

	return () => {
		if (!--watchers) clearInterval(timer)
	}
}

/** Whether a pause ended after this time. Counts one that ends right now, before its timer has run */
export const hasPausedSince = (date: number) => pausedAt > date || Date.now() - lookedAt > 2 * LOOK_MS
