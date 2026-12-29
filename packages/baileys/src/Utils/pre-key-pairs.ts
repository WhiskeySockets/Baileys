import { generateKeyPair } from 'crypto'
import type { KeyPair } from '../Types'
import { Curve } from './crypto'

/** How many keys one upload makes at once. The runtime reads files on the same threads, so this stays small. */
const MAX_AT_ONCE = 2

/**
 * After this the core makes the rest, as retry receipts of the same account wait for the upload. It is about the time that
 * 8 uploads at once take.
 */
const MAX_WAIT_MS = 100

const KEY_LENGTH = 32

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

/**
 * Makes key pairs on the threads of the runtime, so that everything else in the process goes on meanwhile. They have no
 * IDs yet and nothing is saved.
 *
 * It can make fewer than asked, or none, if the runtime can't do it or takes too long. {@link takeKeyPair} makes the rest.
 *
 * Ends at once when it is stopped. A key that comes later, or never, then holds nothing of the account.
 *
 * @param count - how many
 * @param signal - stops it
 * @returns the key pairs, for {@link withKeyPairs}
 */
export const makeKeyPairs = (count: number, signal: AbortSignal) =>
	new Promise<KeyPair[]>(resolve => {
		if (count <= 0 || signal.aborted) return resolve([])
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

/** Only set while {@link withKeyPairs} is on the stack */
let prepared: KeyPair[] = []

/**
 * Lets {@link takeKeyPair} hand out these key pairs, only until `work` returns or first waits. So no other upload can
 * get them.
 */
export const withKeyPairs = <T>(pairs: KeyPair[], work: () => T): T => {
	prepared = pairs
	try {
		return work()
	} finally {
		prepared = []
	}
}

/** @returns a prepared key pair, or a new one from the core if there is none left */
export const takeKeyPair = () => prepared.pop() ?? Curve.generateKeyPair()
