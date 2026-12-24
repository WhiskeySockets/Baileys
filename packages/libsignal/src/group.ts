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
import { errorText, fromCoreError } from './errors.js'
import { using, withCoreAddress, withLock } from './lock.js'
import type { SenderKeyStore, SignalOptions } from './store.js'

const nameOf = (groupId: string, handle: ProtocolAddress): string => {
	const name = new SenderKeyName(groupId, handle)
	try {
		return name.toString()
	} finally {
		name.free()
	}
}

/** The id a sender's record for `groupId` is stored under. */
export const senderKeyId = (groupId: string, sender: SignalAddress): string => {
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
	/** Runs work that can start from nothing: when it fails on the stored record, it runs again as if there was none. */
	replacingUnreadable: <T>(work: () => Promise<T>, onReplaced?: () => void | Promise<void>) => Promise<T>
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
		const id = nameOf(groupId, handle)
		return withLock(store, [{ type: 'sender-key', id }], async () => {
			const pending = new Map<string, Uint8Array>()
			let stored: Uint8Array | null | undefined
			let ignoreStored = false
			const storage: CoreStorage = {
				legacySenderKeyWrites: (options.senderKeyFormat ?? 'legacy') === 'legacy',
				loadSenderKey: async key => {
					const written = pending.get(key)
					if (written || ignoreStored) return written
					stored = undefined
					stored = await store.loadSenderKey(key)
					return stored
				},
				storeSenderKey: (key, record) => {
					pending.set(key, new Uint8Array(record))
				}
			}
			const replacingUnreadable: Context['replacingUnreadable'] = async (work, onReplaced) => {
				try {
					return await work()
				} catch (error) {
					// Without a record to blame, the store or the message is at fault. A panic says nothing about the record.
					if (!stored || errorText(error).startsWith('the core failed')) throw error
					ignoreStored = true
					let result
					try {
						result = await work()
					} catch {
						throw error
					}

					options.logger?.warn({ senderKey: id, err: error }, 'stored sender key is unreadable, replacing it')
					await onReplaced?.()
					return result
				}
			}

			let result: T
			try {
				result = await work({ storage, handle, name: () => new SenderKeyName(groupId, handle), replacingUnreadable })
			} catch (error) {
				throw fromCoreError(error, 'SENDER_KEY_ERROR')
			}

			if (pending.size) await store.commit({ senderKeys: Object.fromEntries(pending) })
			return result
		})
	})

const distribute = ({ storage, name, replacingUnreadable }: Context, options: SignalOptions) =>
	replacingUnreadable(
		() =>
			using(new GroupSessionBuilder(storage), builder =>
				using(name(), async senderKeyName =>
					using(await builder.create(senderKeyName), message => view(message.serialize()))
				)
			),
		options.onSenderKeyReplaced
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
): Promise<Uint8Array> => runGroup(store, groupId, sender, options, context => distribute(context, options))

/**
 * Stores a member's sender key from the distribution message they sent us. It
 * replaces a stored record the core cannot read, which could never decrypt again.
 */
export const processSenderKeyDistribution = (
	store: SenderKeyStore,
	groupId: string,
	sender: SignalAddress,
	distribution: Uint8Array,
	options: SignalOptions = {}
): Promise<void> =>
	runGroup(store, groupId, sender, options, ({ storage, name, replacingUnreadable }) =>
		using(SenderKeyDistributionMessage.deserialize(distribution), message =>
			replacingUnreadable(() =>
				using(new GroupSessionBuilder(storage), builder =>
					using(name(), senderKeyName => builder.process(senderKeyName, message))
				)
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
		const senderKeyDistributionMessage = await distribute(context, options)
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
