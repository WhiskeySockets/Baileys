import type { EventEmitter } from 'events'
import type { BaileysEventEmitter } from '../Types'

/** The emitter inside each event buffer. It is kept here, as everything in `event-buffer.ts` is public. */
export const innerEmitters = new WeakMap<BaileysEventEmitter, EventEmitter>()

/** Whether an app gets the messages: through `on()`, or through a `process()` handler, which gets every event. */
export const hasMessageListener = (ev: BaileysEventEmitter) => {
	const inner = innerEmitters.get(ev)
	// the event buffer itself is the first listener of `event`
	return !!inner && (inner.listenerCount('messages.upsert') > 0 || inner.listenerCount('event') > 1)
}
