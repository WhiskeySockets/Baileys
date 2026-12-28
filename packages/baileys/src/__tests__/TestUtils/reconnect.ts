import P from 'pino'
import { makeLibSignalRepository } from '../../Signal/libsignal'
import type { SignalDataSet, SignalKeyStore } from '../../Types'
import { addTransactionCapability, initAuthCreds, makeCacheableSignalKeyStore } from '../../Utils/auth-utils'
import { Curve, generateSignalPubKey } from '../../Utils/crypto'
import { makeSocketKeys } from '../../Utils/key-owner'
import { openMessage } from '../../Utils/open-messages'
import type { BinaryNode } from '../../WABinary'

const logger = P({ level: 'silent' })

type Rows = { [type: string]: { [id: string]: unknown } }

/** Gives everything that is ready to run its turn */
export const settle = async (turns = 20) => {
	for (let i = 0; i < turns; i++) await new Promise(resolve => setImmediate(resolve))
}

/**
 * Moves fake timers forward. Bun has no `advanceTimersByTimeAsync()`.
 *
 * @param timers - `jest`. A script that is run without a test runner can't load '@jest/globals', and Bun would then
 * keep this file in its cache in a form that fails in tests as well
 */
export const makeAdvance = (timers: { advanceTimersByTime(ms: number): void }) => async (ms: number) => {
	for (let left = ms; left >= 0; left -= 500) {
		timers.advanceTimersByTime(Math.min(left, 500))
		await settle()
	}
}

/** A key store in memory whose saves can be held back before or after they change the rows */
export const makeHeldStore = () => {
	const rows: Rows = {}
	const calls = { get: 0, set: 0 }
	let hold: 'before' | 'after' | undefined
	let held: (() => void)[] = []
	const wait = () => new Promise<void>(resolve => held.push(resolve))
	const keys: SignalKeyStore = {
		get: async (type, ids) => {
			calls.get++
			const bucket = rows[type] ?? {}
			return Object.fromEntries(ids.filter(id => bucket[id] !== undefined).map(id => [id, bucket[id]])) as never
		},
		set: async (data: SignalDataSet) => {
			calls.set++
			// what is changed in it after the call isn't saved, as with a real store
			const changes = Object.entries(data).map(([type, bucket]) => [type, Object.entries(bucket ?? {})] as const)
			if (hold === 'before') await wait()
			for (const [type, bucket] of changes) {
				const saved = (rows[type] ??= {})
				for (const [id, value] of bucket) {
					if (value === null) delete saved[id]
					else saved[id] = value
				}
			}

			if (hold === 'after') await wait()
		}
	}

	return {
		keys,
		rows,
		calls,
		/** the saves that start from now on wait */
		holdSaves: (when: 'before' | 'after' = 'before') => (hold = when),
		/** the saves that start from now on don't wait; those that wait go on doing so */
		stopHolding: () => (hold = undefined),
		releaseSaves: () => {
			hold = undefined
			for (const go of held) go()
			held = []
		},
		heldSaves: () => held.length
	}
}

type KeysOptions = {
	onLost?: () => void
	maxCommitRetries?: number
	delayBetweenTriesMs?: number
	/** gets the warnings */
	warn?: (...args: unknown[]) => void
	/** gets the errors */
	error?: (...args: unknown[]) => void
}
type State = { creds: ReturnType<typeof initAuthCreds>; keys: SignalKeyStore }

/** The keys of a socket that has not logged in yet */
export const makeKeys = (
	{ creds, keys }: State,
	{
		onLost = () => {},
		maxCommitRetries = 1,
		delayBetweenTriesMs = 1,
		warn = () => {},
		error = () => {}
	}: KeysOptions = {}
) => {
	const options = { maxCommitRetries, delayBetweenTriesMs }
	const listening = { ...logger, warn, error } as typeof logger
	const makeTransactions = (store: SignalKeyStore) => addTransactionCapability(store, listening, options)
	return makeSocketKeys({ creds, keys }, makeTransactions, onLost, listening)
}

let messages = 0
/** What a socket does when it begins to read a message */
export const beginMessage = (keys: SignalKeyStore, id = `MESSAGE-${++messages}`): BinaryNode => {
	const node = { tag: 'message', attrs: { id, from: '9990002@lid' } }
	openMessage(keys, node)
	return node
}

/** What an app and its socket do for every connection: a new cache over the keys, and a login */
export const connect = ({ creds, keys: store }: State, options?: Parameters<typeof makeKeys>[1]) => {
	const { keys, takeOver, leave } = makeKeys({ creds, keys: makeCacheableSignalKeyStore(store, logger) }, options)
	takeOver()
	return { keys, takeOver, leave, repository: makeLibSignalRepository({ creds, keys }, logger) }
}

export type Connection = ReturnType<typeof connect>

export const makeAccount = () => {
	const store = makeHeldStore()
	return { ...store, state: { creds: initAuthCreds(), keys: store.keys } }
}

/** Gives both accounts a session with each other, that both have used */
export const introduce = async (
	alice: { connection: Connection; jid: string },
	bob: { connection: Connection; jid: string; creds: ReturnType<typeof initAuthCreds> }
) => {
	const preKey = Curve.generateKeyPair()
	const { signedPreKey, signedIdentityKey, registrationId } = bob.creds
	await bob.connection.keys.set({ 'pre-key': { 1: preKey } })
	await alice.connection.repository.injectE2ESession({
		jid: bob.jid,
		session: {
			registrationId,
			identityKey: generateSignalPubKey(signedIdentityKey.public),
			preKey: { keyId: 1, publicKey: generateSignalPubKey(preKey.public) },
			signedPreKey: {
				keyId: signedPreKey.keyId,
				publicKey: generateSignalPubKey(signedPreKey.keyPair.public),
				signature: signedPreKey.signature
			}
		}
	})
	for (const [from, to] of [
		[alice, bob],
		[bob, alice],
		[alice, bob]
	] as const) {
		const message = await from.connection.repository.encryptMessage({ jid: to.jid, data: Buffer.from('hello') })
		await to.connection.repository.decryptMessage({ jid: from.jid, ...message })
	}
}
