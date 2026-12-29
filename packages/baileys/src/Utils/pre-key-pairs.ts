import { generateKeyPair } from 'crypto'
import type { AuthenticationCreds, KeyPair } from '../Types'
import { Curve } from './crypto'

/** How many keys one upload makes at once. The runtime reads files on the same threads, so this stays small. */
const MAX_AT_ONCE = 2

/** After this the core makes the rest. It takes milliseconds, unless the runtime is overloaded or never answers. */
const MAX_WAIT_MS = 5_000

const KEY_LENGTH = 32

/** Key pairs without an ID yet, by the credentials that they are for */
const prepared = new WeakMap<AuthenticationCreds, KeyPair[]>()

const readKey = (text: string | undefined) => {
	const key = Buffer.from(text || '', 'base64url')
	if (key.length !== KEY_LENGTH) throw new Error('the runtime returned a key of the wrong length')
	return key
}

const makeKeyPair = () =>
	new Promise<KeyPair>((resolve, reject) => {
		generateKeyPair('x25519', undefined, (error, _, privateKey) => {
			try {
				if (error) throw error
				const jwk = privateKey.export({ format: 'jwk' })
				if (jwk.crv !== 'X25519') throw new Error('the runtime returned a key of another curve')
				const key = { public: readKey(jwk.x), private: readKey(jwk.d) }
				// The runtime leaves these bits for the calculation to set. The core stores them set, and the public key is the same.
				key.private[0]! &= 248
				key.private[31] = (key.private[31]! & 127) | 64
				resolve(key)
			} catch (error) {
				reject(error)
			}
		})
	})

/** Ends at once when it is stopped. A key that comes later, or never, then holds nothing of the account. */
const makeKeyPairs = (count: number, signal: AbortSignal) =>
	new Promise<KeyPair[]>(resolve => {
		const pairs: KeyPair[] = []
		let left = count
		const finish = () => {
			left = 0
			clearTimeout(timer)
			signal.removeEventListener('abort', finish)
			resolve(pairs.splice(0))
		}

		const timer = setTimeout(finish, MAX_WAIT_MS)
		signal.addEventListener('abort', finish)
		const makeNext = async () => {
			while (left > 0) {
				left--
				const pair = await makeKeyPair()
				if (signal.aborted) return
				pairs.push(pair)
				if (pairs.length === count) finish()
			}
		}

		for (let i = 0; i < MAX_AT_ONCE; i++) makeNext().catch(finish)
	})

/**
 * Makes key pairs on the threads of the runtime, so that everything else in the process goes on meanwhile. Nothing is
 * saved, and they get their IDs only when {@link takeKeyPair} hands them out.
 *
 * It can make fewer than asked, or none, if the runtime can't do it or takes too long. The rest is then made when it
 * is needed.
 *
 * @param creds - whose keys they are. Call {@link dropKeyPairs} when you are done
 * @param count - how many
 * @param signal - stops it
 */
export const prepareKeyPairs = async (creds: AuthenticationCreds, count: number, signal: AbortSignal) => {
	if (count > 0) prepared.set(creds, await makeKeyPairs(count, signal))
}

/** @returns a prepared key pair, or a new one from the core if there is none left */
export const takeKeyPair = (creds: AuthenticationCreds) => prepared.get(creds)?.pop() ?? Curve.generateKeyPair()

/** Forgets the key pairs that nobody took */
export const dropKeyPairs = (creds: AuthenticationCreds) => {
	prepared.delete(creds)
}
