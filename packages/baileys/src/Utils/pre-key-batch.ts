import type { AuthenticationCreds, AuthenticationState, KeyPair, SignalKeyStore } from '../Types'
import { Curve } from './crypto'
import { makeMutex } from './make-mutex'
import { findPreKeyIds } from './pre-key-ids'
import { getNextPreKeysNode } from './signal'

/** How many pre-keys are made before the event loop gets to do other things. They take about 5 ms. */
export const PRE_KEYS_PER_TURN = 100

/**
 * One account at a time in the whole process. The first accounts are then done early, not all of them late, and the
 * event loop never has to wait for the keys of several accounts in the same pass.
 */
const batches = makeMutex()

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
 * Makes the key pairs for an upload, a few in each pass of the event loop. They have no IDs yet, so this needs no lock.
 *
 * @param missing - how many keys the upload needs
 * @param assertActive - called before every few keys. Throw from it to stop
 * @returns the key pairs
 */
export const prepareKeyPairs = async (missing: number, assertActive: () => void) => {
	const pairs: KeyPair[] = []
	if (missing <= 0) return pairs

	await batches.mutex(async () => {
		while (pairs.length < missing) {
			assertActive()
			const size = Math.min(PRE_KEYS_PER_TURN, missing - pairs.length)
			for (let i = 0; i < size; i++) pairs.push(Curve.generateKeyPair())
			// also after the last ones, as the next account starts right after this
			await new Promise<void>(resolve => setImmediate(resolve))
		}
	})

	return pairs
}

/**
 * Same as {@link getNextPreKeysNode}, but uses key pairs made before. Call it in the transaction that guards the IDs.
 *
 * @param state - your credentials and keys
 * @param count - how many keys to upload
 * @param pairs - from {@link prepareKeyPairs}
 * @returns the stanza, and the two changes for the credentials. Or nothing, if there are too few pairs. `count` pairs
 * are always enough
 */
export const getPreKeysNodeWith = async ({ creds, keys }: AuthenticationState, count: number, pairs: KeyPair[]) => {
	const { first, next, stored } = await findPreKeyIds({ creds, keys }, count)
	const missing = Math.max(countMissingPreKeys({ nextPreKeyId: next, firstUnuploadedPreKeyId: first }, count), 0)
	if (pairs.length < missing) return undefined

	const newPreKeys = Object.fromEntries(pairs.slice(0, missing).map((pair, i) => [next + i, pair]))
	await keys.set({ 'pre-key': newPreKeys })
	const preKeys = { ...stored, ...newPreKeys }
	// saved and not uploaded, like the keys left over from an upload that failed
	const saved = { ...creds, nextPreKeyId: next + missing, firstUnuploadedPreKeyId: first }
	const savedKeys: SignalKeyStore = { ...keys, get: (async () => preKeys) as SignalKeyStore['get'] }
	const result = await getNextPreKeysNode({ creds: saved, keys: savedKeys }, count)
	// when IDs were skipped, an upload that fails must not go back to them
	if (first > creds.firstUnuploadedPreKeyId) result.allocUpdate.firstUnuploadedPreKeyId = first
	return result
}
