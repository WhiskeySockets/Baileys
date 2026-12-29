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

/** Total grace period for a message whose key has been consumed, including transport shutdown. */
export const MAX_USED_MESSAGE_WAIT_MS = 60_000

export type InboundReceiver = {
	hasPending: () => boolean
	/** by `performance.now()`, so that a changed system time can't move it */
	deadline?: number
	saved?: () => void
	finish: () => Promise<void> | void
	waiters?: Set<(receiver: InboundReceiver) => void>
}

export const inboundByEmitter = new WeakMap<object, InboundReceiver>()

// A replacement can start even before end() is called. Keeping credentials must not keep sockets alive.
const receivers = new WeakMap<object, Set<WeakRef<InboundReceiver>>>()

export const registerReceiver = (creds: object, ev: object, receiver: InboundReceiver) => {
	let group = receivers.get(creds)
	if (!group) {
		group = new Set()
		receivers.set(creds, group)
	}

	const ref = new WeakRef(receiver)
	group.add(ref)
	inboundByEmitter.set(ev, receiver)
	return () => {
		group.delete(ref)
		if (!group.size) receivers.delete(creds)
		inboundByEmitter.delete(ev)
	}
}

/** Wait only for other sockets. A reconnect on the same socket keeps its own receive queue. */
export const waitForDelivery = (creds: object, ev: object, connect: () => void) => {
	const group = receivers.get(creds)
	if (!group) return
	const own = inboundByEmitter.get(ev)
	if (own && group.size === 1) return
	const waiting = new Set<InboundReceiver>()
	for (const ref of group) {
		const receiver = ref.deref()
		if (!receiver) group.delete(ref)
		else if (receiver !== own && receiver.hasPending()) waiting.add(receiver)
	}

	if (!waiting.size) return
	const cancel = () => {
		clearTimeout(timer)
		for (const receiver of waiting) receiver.waiters?.delete(done)
		waiting.clear()
	}

	const resume = () => {
		cancel()
		connect()
	}

	const done = (receiver: InboundReceiver) => {
		if (waiting.delete(receiver) && !waiting.size) resume()
	}

	const timer = setTimeout(resume, MAX_USED_MESSAGE_WAIT_MS)
	for (const receiver of waiting) {
		receiver.waiters ??= new Set()
		receiver.waiters.add(done)
	}

	return cancel
}

/**
 * The store for one received message, which stops its decryption when the socket is destroyed. A read may have waited
 * past that, so each one is followed by a check. Nothing else may use this store.
 */
export const stopWhenDestroyed = (store: SignalStore, inbound: InboundDecryption): SignalStore => {
	const stop = () => new Error('The socket was destroyed before the message was decrypted')
	const stopIfLeft = () => {
		if (inbound.hasUsedKey) return
		inbound.isStopped ||= inbound.isLeftToNextSocket()
		if (inbound.isStopped) throw stop()
	}

	return {
		...store,
		loadSession: async id => {
			const session = await store.loadSession(id)
			stopIfLeft()
			return session
		},
		loadSenderKey: async id => {
			const key = await store.loadSenderKey(id)
			stopIfLeft()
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
			stopIfLeft()
			inbound.hasUsedKey = true
			return store.commit(writes)
		}
	}
}
