import type { SignalStore } from 'libsignal'

/** The decryption of one received message. All its parts share it. */
export type InboundDecryption = {
	/** Whether the socket is destroyed and the server sends the message to the next one. */
	isLeftToNextSocket: () => boolean
	/** A message key was used up, so the message can't be left any more. */
	hasUsedKey?: boolean
	/** It was left before any message key was used up. */
	isStopped?: boolean
}

/** The decryption that the options of a `decryptMessage` or `decryptGroupMessage` call belong to. */
export const inboundDecryptions = new WeakMap<object, InboundDecryption>()

/** Only the built-in migration accepts the message's lifetime. Keep calls to custom repositories unchanged. */
export const inboundMigrations = new WeakSet<object>()

/** Event emitters of destroyed sockets, which nobody listens to. */
export const destroyedEmitters = new WeakSet<object>()

const stop = () => new Error('The socket was destroyed before the message was decrypted')

/** Throws if the message is left to the next socket. */
export const stopIfLeft = (inbound: InboundDecryption) => {
	if (inbound.hasUsedKey) return
	inbound.isStopped ||= inbound.isLeftToNextSocket()
	if (inbound.isStopped) throw stop()
}

/**
 * The store for one received message, which stops its decryption when the socket is destroyed. A read may have waited
 * past that, so each one is followed by a check. Nothing else may use this store.
 */
export const stopWhenDestroyed = (store: SignalStore, inbound: InboundDecryption): SignalStore => {
	return {
		...store,
		loadSession: async id => {
			const session = await store.loadSession(id)
			stopIfLeft(inbound)
			return session
		},
		loadSenderKey: async id => {
			const key = await store.loadSenderKey(id)
			stopIfLeft(inbound)
			return key
		},
		// Stopping is no failure: the transaction ends normally, and saves what others put into it.
		transaction: async (records, work) => {
			const done = await store.transaction!(records, async () => {
				try {
					return { result: await work() }
				} catch (error) {
					if (!inbound.isStopped) throw error
				}
			})
			if (!done) throw stop()
			return done.result
		},
		commit: async writes => {
			stopIfLeft(inbound)
			inbound.hasUsedKey = true
			return store.commit(writes)
		}
	}
}
