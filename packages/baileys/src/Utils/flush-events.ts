import type { BaileysEventEmitter, BaileysEventMap } from '../Types'
import type { ILogger } from './logger'

/**
 * Sends the held events when the app didn't ask for it. The error of a listener is logged, so it doesn't stop what the
 * library does next.
 */
export const flushEvents = (ev: { flush(): boolean }, logger: ILogger) => {
	try {
		ev.flush()
	} catch (err) {
		logger.error({ err }, 'a listener failed on held events')
	}
}

/** The message events that the library itself emits */
export const ownMessages = new WeakSet<object>()

/**
 * Emits a message of the library itself. If only some listeners fail on it, the error is logged, as the others have the
 * message and must not get it again. If all fail, it is thrown, so a repeat of the message can still reach the app.
 */
export const emitMessages = (ev: Pick<BaileysEventEmitter, 'emit'>, upsert: BaileysEventMap['messages.upsert']) => {
	ownMessages.add(upsert)
	ev.emit('messages.upsert', upsert)
}
