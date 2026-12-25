import type { WAMessageKey } from '../Types'
import { makeBoundedLRU } from '../Utils/bounded-lru'

/** how many reported messages can still be corrected by a late answer */
const MAX_REPORTED = 200

type OpenSend = { key: WAMessageKey; isLost: boolean }

/**
 * Finds messages that were written to a connection that was already lost. Such a write reports no error, so only
 * this shows that the message very probably did not arrive.
 */
export const makeLostSends = () => {
	/** messages that are being written, and lost ones until the connection ends */
	const open = new Map<string, OpenSend>()
	const reported = makeBoundedLRU<string, WAMessageKey>(MAX_REPORTED)

	return {
		/** Call before the write. */
		track(key: WAMessageKey) {
			const id = key.id!
			const send: OpenSend = { key: { ...key }, isLost: false }
			open.set(id, send)
			const forget = () => {
				if (open.get(id) === send) open.delete(id)
			}

			return {
				/** The write is done. An answer that came before this has already removed the message. */
				written: (isConnectionLost: boolean) => {
					if (isConnectionLost) send.isLost = true
					else forget()
				},
				/** The send failed, so the caller knows about it. */
				forget
			}
		},
		/** The connection ended: returns the messages to report. */
		takeLost() {
			const keys = [...open.values()].filter(({ isLost }) => isLost).map(({ key }) => key)
			open.clear()
			for (const key of keys) reported.set(key.id!, key)
			return keys
		},
		/** The server or a recipient answered. Returns the message's key if it was reported as lost before. */
		confirm(id: string) {
			open.delete(id)
			const key = reported.get(id)
			if (key) reported.delete(id)
			return key
		},
		clear() {
			open.clear()
			reported.clear()
		}
	}
}

export type LostSends = ReturnType<typeof makeLostSends>
