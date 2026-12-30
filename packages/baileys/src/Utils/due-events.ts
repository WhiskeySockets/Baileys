/**
 * How to send the events that only wait for the short delay of their event buffer, by event emitter. Not a method of the
 * emitter, because apps can implement that type themselves.
 */
const dueEvents = new WeakMap<object, { send: () => void; whenSent: () => Promise<void> | undefined }>()

export const registerDueEvents = (ev: object, send: () => void, whenSent: () => Promise<void> | undefined) => {
	dueEvents.set(ev, { send, whenSent })
}

/** Sends the held events now if they only wait for that delay. Does nothing while anything still holds them back. */
export const sendDueEvents = (ev: object) => dueEvents.get(ev)?.send()

/** Waits until the app got the event that was just emitted. Gives nothing if it was not held back. */
export const whenEventSent = (ev: object) => dueEvents.get(ev)?.whenSent()
