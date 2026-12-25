import { generateKeyPair } from 'crypto'
import type { AuthenticationCreds, AuthenticationState, KeyPair } from '../Types'
import { Curve } from './crypto'
import { makeMutex } from './make-mutex'
import { getNextPreKeysNode } from './signal'

/**
 * How many pre-keys are made at the same time. File access, DNS lookups and other crypto work use the same threads,
 * so they never have to wait for more than this many keys.
 */
export const PRE_KEY_JOBS = 32

/** One account at a time in the whole process. The first accounts are then done early, not all of them late. */
const batches = makeMutex()

// Both encodings are a fixed header (RFC 8410) followed by the 32 bytes of the key
const SPKI_LENGTH = 44
const PKCS8_LENGTH = 48
const KEY_LENGTH = 32

const generateOnThreadPool = () =>
	new Promise<KeyPair>((resolve, reject) => {
		generateKeyPair(
			'x25519',
			{
				publicKeyEncoding: { type: 'spki', format: 'der' },
				privateKeyEncoding: { type: 'pkcs8', format: 'der' }
			},
			(err, spki, pkcs8) => {
				if (err || spki.length !== SPKI_LENGTH || pkcs8.length !== PKCS8_LENGTH) {
					reject(err ?? new Error('unexpected X25519 key encoding'))
					return
				}

				const privateKey = Buffer.from(pkcs8.subarray(-KEY_LENGTH))
				// the form in which the core saves private keys. Bun's crypto library leaves these bits random
				privateKey[0]! &= 248
				privateKey[31]! = (privateKey[31]! & 127) | 64
				resolve({ private: privateKey, public: Buffer.from(spki.subarray(-KEY_LENGTH)) })
			}
		)
	})

/** The core makes the key if the runtime's crypto library can't, for example in FIPS mode. */
const makeKeyPair = () => generateOnThreadPool().catch(() => Curve.generateKeyPair())

/**
 * @param creds - your credentials
 * @param count - how many pre-keys you want to upload
 * @returns how many of them have to be made. Can be negative
 */
export const countMissingPreKeys = (
	{ nextPreKeyId, firstUnuploadedPreKeyId }: Pick<AuthenticationCreds, 'nextPreKeyId' | 'firstUnuploadedPreKeyId'>,
	count: number
) => count - (nextPreKeyId - firstUnuploadedPreKeyId)

/**
 * Makes the key pairs for an upload without holding up the event loop. They have no IDs yet, so this needs no lock.
 *
 * @param missing - how many keys the upload needs
 * @param assertActive - called every few keys. Throw from it to stop
 * @returns the key pairs. None if only a few are missing: {@link getPreKeysNodeWith} makes those at once
 */
export const prepareKeyPairs = async (missing: number, assertActive: () => void) => {
	const pairs: KeyPair[] = []
	if (missing > PRE_KEY_JOBS) {
		await batches.mutex(async () => {
			while (pairs.length < missing) {
				assertActive()
				const size = Math.min(PRE_KEY_JOBS, missing - pairs.length)
				pairs.push(...(await Promise.all(Array.from({ length: size }, makeKeyPair))))
			}
		})
	}

	return pairs
}

/**
 * Same as {@link getNextPreKeysNode}, but uses key pairs made before. Call it in the transaction that guards the IDs.
 *
 * @param state - your credentials and keys
 * @param count - how many keys to upload
 * @param pairs - from {@link prepareKeyPairs}
 * @returns the stanza, and the two changes for the credentials
 */
export const getPreKeysNodeWith = async ({ creds, keys }: AuthenticationState, count: number, pairs: KeyPair[]) => {
	const { nextPreKeyId } = creds
	// more than there are pairs if a retry receipt has left older unsent keys behind in the meantime
	const missing = Math.max(0, countMissingPreKeys(creds, count))
	const ids = Array.from({ length: missing }, (_, i) => String(nextPreKeyId + i))
	const stored = pairs.length && missing ? await keys.get('pre-key', ids) : {}
	if (!pairs.length || !missing || ids.some(id => stored[id])) {
		// Nothing to save here, or the store is ahead of these credentials and the IDs have to change.
		// The second is rare and makes new keys.
		return getNextPreKeysNode({ creds, keys }, count)
	}

	const newPreKeys = Object.fromEntries(pairs.slice(0, missing).map((pair, i) => [ids[i]!, pair]))
	await keys.set({ 'pre-key': newPreKeys })
	// saved and not uploaded, like the keys left over from an upload that failed
	const saved = { ...creds, nextPreKeyId: nextPreKeyId + Math.min(pairs.length, missing) }
	return getNextPreKeysNode({ creds: saved, keys }, count)
}
