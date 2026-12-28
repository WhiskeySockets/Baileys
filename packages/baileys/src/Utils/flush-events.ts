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
