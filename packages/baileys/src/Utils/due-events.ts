/**
 * How to send the events that only wait for the short delay of their event buffer, by event emitter. Not a method of the
 * emitter, because apps can implement that type themselves.
 */
const dueEvents = new WeakMap<object, () => void>()

export const registerDueEvents = (ev: object, send: () => void) => {
	dueEvents.set(ev, send)
}

/** Sends the held events now if they only wait for that delay. Does nothing while a `buffer()` still holds them back. */
export const sendDueEvents = (ev: object) => dueEvents.get(ev)?.()
