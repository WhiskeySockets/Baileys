/**
 * Group messages with sender keys. Each sender has one sender-key record per
 * group; its distribution message lets the other members decrypt.
 */
import type { SignalStorage as CoreStorage } from 'baileys-core'
import {
	GroupCipher,
	GroupSessionBuilder,
	ProtocolAddress,
	SenderKeyDistributionMessage,
	SenderKeyName
} from 'baileys-core'
import type { SignalAddress } from './address.js'
import { view } from './bytes.js'
import { fromCoreError } from './errors.js'
import { withCoreAddress, withLock } from './lock.js'
import type { SenderKeyStore, SignalOptions } from './store.js'

type Freeable = { free(): void }

const using = async <R extends Freeable, T>(handle: R, work: (handle: R) => T | Promise<T>): Promise<T> => {
	try {
		return await work(handle)
	} finally {
		handle.free()
	}
}

const nameOf = (groupId: string, handle: ProtocolAddress): string => {
	const name = new SenderKeyName(groupId, handle)
	try {
		return name.toString()
	} finally {
		name.free()
	}
}

const SURROGATE = /[\ud800-\udfff]/
const DOT_OR_SURROGATE = /[.\ud800-\udfff]/

/** The id a sender's record for `groupId` is stored under. */
export const senderKeyId = (groupId: string, sender: SignalAddress): string => {
	if (
		typeof groupId === 'string' &&
		typeof sender.name === 'string' &&
		typeof sender.deviceId === 'number' &&
		sender.deviceId >>> 0 === sender.deviceId &&
		!DOT_OR_SURROGATE.test(sender.name) &&
		!SURROGATE.test(groupId)
	) {
		return `${groupId}::${sender.name}::${sender.deviceId}`
	}

	// The core refuses the other values or changes them to fit.
	const handle = new ProtocolAddress(sender.name, sender.deviceId)
	try {
		return nameOf(groupId, handle)
	} finally {
		handle.free()
	}
}

type Context = {
	storage: CoreStorage
	handle: ProtocolAddress
	name: () => SenderKeyName
	build: <R>(own: boolean, work: () => Promise<R>) => Promise<R>
}

// Only these failures identify the stored record. A failure to encrypt or to process a message
// says nothing about whether the key can still open other messages.
const unreadable = (error: unknown, row: Uint8Array) => {
	const message = error instanceof Error ? error.message : String(error)
	if (message === 'invalid state in load_sender_key' || message === 'invalid state in migrate_sender_key') return true
	// Core 0.6.1 forwards the JSON parser's error for a truncated legacy array.
	if (message.startsWith('JsValue(SyntaxError:') && row instanceof Uint8Array) {
		const json = Buffer.from(row).toString().trimStart()
		if (json.startsWith('[')) {
			try {
				JSON.parse(json)
			} catch {
				return true
			}
		}
	}

	return false
}

/**
 * Locks the sender's record, lets the core read it through an in-memory
 * overlay, and commits what the core wrote once the operation succeeds.
 */
const runGroup = <T>(
	store: SenderKeyStore,
	groupId: string,
	sender: SignalAddress,
	options: SignalOptions,
	work: (context: Context) => Promise<T>
): Promise<T> =>
	withCoreAddress(sender, async handle => {
		const id = senderKeyId(groupId, sender)
		// `withLock` uses the store's transaction if it has one right now
		const locked = Boolean(store.transaction)
		return withLock(store, [{ type: 'sender-key', id }], async () => {
			// Distribution and encryption use the same row while the store holds its lock.
			// Without a transaction another process can update it between those calls.
			let loaded = false
			let stored: Uint8Array | null | undefined
			let pending: Uint8Array | undefined
			let ignoreStored = false
			let created = false
			let replaced = false
			const storage: CoreStorage = {
				legacySenderKeyWrites: (options.senderKeyFormat ?? 'legacy') === 'legacy',
				loadSenderKey: async key => {
					if (key !== id) return store.loadSenderKey(key)
					if (pending) return pending
					if (ignoreStored) return undefined
					if (!locked || !loaded) {
						stored = await store.loadSenderKey(id)
						loaded = true
					}

					return stored
				},
				storeSenderKey: (_, record) => {
					pending = new Uint8Array(record)
				}
			}

			const build: Context['build'] = async (own, work) => {
				let result
				try {
					result = await work()
				} catch (error) {
					if (!stored || pending || !unreadable(error, stored)) throw error
					ignoreStored = true
					result = await work()
				}

				// create() only writes when it made a key. This also covers rows the core treats as missing.
				if (own && pending) {
					if (stored == null) created = true
					else replaced = true
				}
				return result
			}

			let result: T
			try {
				result = await work({
					storage,
					handle,
					build,
					name: () => new SenderKeyName(groupId, handle)
				})
			} catch (error) {
				throw fromCoreError(error, 'SENDER_KEY_ERROR')
			}

			if (created) await options.onSenderKeyCreated?.()
			if (replaced) await options.onSenderKeyReplaced?.()
			if (pending) await store.commit({ senderKeys: { [id]: pending } })
			return result
		})
	})

const distribute = ({ storage, name, build }: Context) =>
	using(new GroupSessionBuilder(storage), builder =>
		using(name(), async senderKeyName =>
			using(await build(true, () => builder.create(senderKeyName)), message => view(message.serialize()))
		)
	)

/**
 * Our distribution message for `groupId`, creating our sender key on first
 * use. Send it to every member over their 1:1 sessions.
 */
export const createSenderKeyDistribution = (
	store: SenderKeyStore,
	groupId: string,
	sender: SignalAddress,
	options: SignalOptions = {}
): Promise<Uint8Array> => runGroup(store, groupId, sender, options, distribute)

/** Stores a member's sender key from the distribution message they sent us. */
export const processSenderKeyDistribution = (
	store: SenderKeyStore,
	groupId: string,
	sender: SignalAddress,
	distribution: Uint8Array,
	options: SignalOptions = {}
): Promise<void> =>
	runGroup(store, groupId, sender, options, ({ storage, name, build }) =>
		using(SenderKeyDistributionMessage.deserialize(distribution), message =>
			using(new GroupSessionBuilder(storage), builder =>
				using(name(), senderKeyName => build(false, () => builder.process(senderKeyName, message)))
			)
		)
	)

/**
 * Encrypts with our sender key for `groupId`, creating it on first use. The
 * distribution message is returned too, for members that do not have it yet.
 */
export const groupEncrypt = (
	store: SenderKeyStore,
	groupId: string,
	sender: SignalAddress,
	plaintext: Uint8Array,
	options: SignalOptions = {}
): Promise<{ ciphertext: Uint8Array; senderKeyDistributionMessage: Uint8Array }> =>
	runGroup(store, groupId, sender, options, async context => {
		const senderKeyDistributionMessage = await distribute(context)
		const ciphertext = await using(new GroupCipher(context.storage, groupId, context.handle), cipher =>
			cipher.encrypt(plaintext)
		)
		return { ciphertext: view(ciphertext), senderKeyDistributionMessage }
	})

/** Decrypts a member's group message. Throws `NO_SESSION` without their sender key. */
export const groupDecrypt = (
	store: SenderKeyStore,
	groupId: string,
	sender: SignalAddress,
	ciphertext: Uint8Array,
	options: SignalOptions = {}
): Promise<Uint8Array> =>
	runGroup(store, groupId, sender, options, async ({ storage, handle }) =>
		view(await using(new GroupCipher(storage, groupId, handle), cipher => cipher.decrypt(ciphertext)))
	)
