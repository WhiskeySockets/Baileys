import type { AuthenticationState, KeyPair } from '../Types'

/**
 * Finds the IDs for an upload. If a saved key is in the way or one is missing, all IDs up to there are left behind.
 *
 * @param state - your credentials and keys
 * @param count - how many keys you want to upload
 * @returns the first ID to upload, the first ID without a key, and the saved keys from the first ID on
 */
export const findPreKeyIds = async ({ creds, keys }: AuthenticationState, count: number) => {
	let first = creds.firstUnuploadedPreKeyId
	let next = Math.max(creds.nextPreKeyId, first)
	for (;;) {
		const found = await keys.get(
			'pre-key',
			Array.from({ length: count }, (_, i) => String(first + i))
		)
		const stored: { [id: string]: KeyPair } = {}
		// If one is taken, the credentials are older than the store, so continue after the keys it has.
		// If one is missing, its save failed, or it was sent and used and the confirmation of the upload got lost. That
		// looks the same here, and an ID that was sent must not get another key.
		let isUsable = true
		let end = next
		for (let id = first; id < first + count; id++) {
			const key = found[id]
			if (key) stored[id] = key
			const shouldBeSaved = id < next
			if (!!key !== shouldBeSaved) isUsable = false
			if (key && !shouldBeSaved) end = id + 1
		}

		if (isUsable) return { first, next, stored }
		first = next = end
	}
}
