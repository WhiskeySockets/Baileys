import { generateKeyPair } from 'crypto'
import type { AuthenticationCreds, KeyPair } from '../Types'
import { Curve } from './crypto'
import { makeMutex } from './make-mutex'

/**
 * How many keys the whole process makes at once. Bun reads files on the same threads: with 3 a read takes as long as
 * without this, and with 32 many times longer.
 */
const MAX_AT_ONCE = 3

const KEY_LENGTH = 32

/** One batch at a time in the whole process, so the first accounts are done early and not all of them late */
const batches = makeMutex()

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

/**
 * Makes key pairs on the threads of the runtime, so that everything else in the process goes on meanwhile. Nothing is
 * saved, and they get their IDs only when {@link takeKeyPair} hands them out.
 *
 * It can make fewer than asked, or none, if the runtime can't do it. The rest is then made when it is needed.
 *
 * @param creds - whose keys they are. Call {@link dropKeyPairs} when you are done
 * @param count - how many
 * @param isNeeded - asked before each key. Return false to stop
 */
export const prepareKeyPairs = async (creds: AuthenticationCreds, count: number, isNeeded: () => boolean) => {
	if (count <= 0) return

	const pairs: KeyPair[] = []
	await batches.mutex(async () => {
		let left = count
		const makeNext = async () => {
			while (left > 0 && isNeeded()) {
				left--
				pairs.push(await makeKeyPair())
			}
		}

		await Promise.all(
			Array.from({ length: MAX_AT_ONCE }, () =>
				makeNext().catch(() => {
					left = 0
				})
			)
		)
	})
	prepared.set(creds, pairs)
}

/** @returns a prepared key pair, or a new one from the core if there is none left */
export const takeKeyPair = (creds: AuthenticationCreds) => prepared.get(creds)?.pop() ?? Curve.generateKeyPair()

/** Forgets the key pairs that nobody took */
export const dropKeyPairs = (creds: AuthenticationCreds) => {
	prepared.delete(creds)
}
