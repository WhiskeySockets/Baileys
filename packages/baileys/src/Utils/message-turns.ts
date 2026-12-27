import { clearTimeout, setTimeout } from 'node:timers'
import { runOutsideContext } from './async-context'

/** A send that needs keys for fewer devices doesn't wait, and isn't counted */
export const LARGE_SEND_DEVICES = 8
/** So many large sends ask for keys and set up sessions at the same time. All connections in the process share them. */
const PLACES = 16
/** After this the next one may start as well, so a server that doesn't answer or a slow store can't hold up the others */
const HOLD_MS = 500

/** Those without a place yet, in the order they came. A set, so that one that ends early can leave from the middle. */
const waiting = new Set<() => void>()
let taken = 0

const leave = () => {
	const [next] = waiting
	if (next) next()
	else taken--
}

/**
 * Everything a large send has read and prepared stays in memory until it is out. When hundreds of connections write to
 * a new group at once, taking turns with single handshakes would keep all of these sends half-finished until the end.
 *
 * @returns `place` resolves when the send may ask for the keys. `end` must be called when the sessions are set up or
 * nobody needs them any more. It also ends the waiting. More calls do nothing.
 */
export const joinLargeSends = () => {
	let timer: ReturnType<typeof setTimeout> | undefined
	let hasPlace = false
	let isDone = false
	let start!: () => void
	const place = new Promise<void>(resolve => (start = resolve))

	const giveBack = () => {
		if (!hasPlace) return
		hasPlace = false
		clearTimeout(timer)
		leave()
	}

	const take = () => {
		waiting.delete(take)
		hasPlace = true
		// or the timer would keep the key store transaction of this send in memory
		timer = runOutsideContext(() => setTimeout(giveBack, HOLD_MS))
		start()
	}

	const end = () => {
		if (isDone) return
		isDone = true
		waiting.delete(take)
		giveBack()
		start()
	}

	if (taken < PLACES) {
		taken++
		take()
	} else {
		waiting.add(take)
	}

	return { place, end }
}
