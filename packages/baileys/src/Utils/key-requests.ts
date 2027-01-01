/**
 * Tells whether a session is newer than the keys that WhatsApp answers with. A contact can register again after we have
 * asked for the keys and write to us before the answer is used. Their message starts a session with the new identity,
 * and the keys in the answer are of the old one.
 */
type KeyRequest = { creds: object; order: number }

/** Only while a request of these credentials is open: which identities were seen, and when */
const openRequests = new WeakMap<object, { count: number; seen: Map<string, number> }>()
/** Orders the requests and the messages. It is not a time, which the system can change. */
let order = 0

/** The request that an answer, or the keys of one device in it, belongs to */
export const keyRequests = new WeakMap<object, KeyRequest>()

const nameOf = (identity: Uint8Array) => Buffer.from(identity.subarray(-32)).toString('base64')

export const endKeyRequest = (answer: object, request = keyRequests.get(answer)) => {
	if (!request || !keyRequests.delete(answer)) return
	const open = openRequests.get(request.creds)!
	if (!--open.count) openRequests.delete(request.creds)
}

/** Asks for keys. The request is open until `parseAndInjectE2ESessions` is done with the answer. */
export const askForKeys = async <T extends object>(creds: object, ask: () => Promise<T>): Promise<T> => {
	const open = openRequests.get(creds) ?? { count: 0, seen: new Map() }
	open.count++
	openRequests.set(creds, open)
	const request = { creds, order: ++order }
	// stands for the answer until there is one
	keyRequests.set(request, request)
	try {
		const answer = await ask()
		keyRequests.set(answer, request)
		keyRequests.delete(request)
		return answer
	} catch (error) {
		endKeyRequest(request)
		throw error
	}
}

/** Identities about to be saved that say nothing about now: from a message sent while we were offline, or an answer */
export const undatedIdentities = new WeakSet<Uint8Array>()

/** Notes that a device has this identity: it has just sent it, or `request` has given it. */
export const seeIdentity = (creds: object, identity: Uint8Array, request?: KeyRequest) => {
	const seen = openRequests.get(creds)?.seen
	if (!seen || (!request && undatedIdentities.has(identity))) return
	const name = nameOf(identity)
	seen.set(name, Math.max(seen.get(name) ?? 0, request?.order ?? ++order))
}

/** Whether a device has sent this identity, or a later request has given it, since `request` */
export const isNewerThan = (request: KeyRequest, identity: Uint8Array) =>
	(openRequests.get(request.creds)?.seen.get(nameOf(identity)) ?? 0) > request.order
