import type { AuthenticationCreds, AuthenticationState, KeyPair, SignalKeyStore } from '../Types'
import { Curve } from './crypto'
import { makeMutex } from './make-mutex'
import { getNextPreKeysNode, getPreKeys } from './signal'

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
 * @returns the stanza, and the two changes for the credentials
 */
export const getPreKeysNodeWith = async ({ creds, keys }: AuthenticationState, count: number, pairs: KeyPair[]) => {
	const { nextPreKeyId, firstUnuploadedPreKeyId } = creds
	// more than there are pairs if a retry receipt has left older unsent keys behind in the meantime
	const missing = countMissingPreKeys(creds, count)
	if (!pairs.length || missing <= 0) return getNextPreKeysNode({ creds, keys }, count)

	const end = firstUnuploadedPreKeyId + count
	const stored = await getPreKeys(keys, firstUnuploadedPreKeyId, end)
	// a transaction asks the store again for keys it doesn't have, so these IDs are answered from the read above
	const readOnce: SignalKeyStore = {
		...keys,
		get: (async (type, ids) =>
			type === 'pre-key' && ids.every(id => Number(id) < end) ? stored : keys.get(type, ids)) as SignalKeyStore['get']
	}

	for (let id = nextPreKeyId; id < end; id++) {
		// The store is ahead of these credentials and the IDs have to change. This is rare and makes new keys.
		if (stored[id]) return getNextPreKeysNode({ creds, keys: readOnce }, count)
	}

	const newPreKeys = Object.fromEntries(pairs.slice(0, missing).map((pair, i) => [nextPreKeyId + i, pair]))
	await keys.set({ 'pre-key': newPreKeys })
	Object.assign(stored, newPreKeys)
	// saved and not uploaded, like the keys left over from an upload that failed
	const saved = { ...creds, nextPreKeyId: nextPreKeyId + Math.min(pairs.length, missing) }
	return getNextPreKeysNode({ creds: saved, keys: readOnce }, count)
}
