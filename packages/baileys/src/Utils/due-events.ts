/**
 * How to send the events that no `buffer()` holds back, by event emitter. Not a method of the
 * emitter, because apps can implement that type themselves.
 */
const dueEvents = new WeakMap<object, () => void>()

export const registerDueEvents = (ev: object, send: () => void) => {
	dueEvents.set(ev, send)
}

/** Sends the waiting events now, also while functions are running. Does nothing while a `buffer()` holds them back. */
export const sendDueEvents = (ev: object) => dueEvents.get(ev)?.()
