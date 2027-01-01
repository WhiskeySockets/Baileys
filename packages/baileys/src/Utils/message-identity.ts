import { jidNormalizedUser } from '../WABinary'

/** The parts of a message key that say which message it is. IDs are chosen by the sender, so the ID alone is not enough. */
export type MessageIdentity = {
	/** The chat. */
	remoteJid?: string | null
	/** The message's ID. */
	id?: string | null
	/** Whether you sent it. */
	fromMe?: boolean | null
	/** The sender in a group or broadcast. */
	participant?: string | null
}

/**
 * One string for a message identity, for use as a map or cache key.
 * Device suffixes are dropped, so copies of one message from different devices match.
 * The same author under a LID and a phone number stays two identities: that can duplicate, never merge two authors.
 *
 * @param key - the message's key, or the parts of it that are known
 * @returns the identity as a string
 */
export const stringifyMessageIdentity = (key: MessageIdentity): string => {
	const remoteJid = jidNormalizedUser(key.remoteJid ?? undefined)
	const participant = jidNormalizedUser(key.participant ?? undefined)
	// Your own messages and direct chats are sometimes named with the author as participant and sometimes
	// without: that author is already in `fromMe` or in the chat, so it must not split one message in two.
	const author = key.fromMe || participant === remoteJid ? '' : participant
	return JSON.stringify([remoteJid, key.id ?? '', key.fromMe ? 1 : 0, author])
}

/**
 * The identity with the author left out, for answers that do not name one.
 * The phone's placeholder resend answer can omit the participant, so the request
 * is also indexed under this form; it only ever resolves when one candidate is waiting.
 *
 * @param identity - a string from `stringifyMessageIdentity`
 * @returns the author-less identity, or undefined when it already has no author
 */
export const messageIdentityWithoutAuthor = (identity: string): string | undefined => {
	try {
		const [remoteJid, id, fromMe, author] = JSON.parse(identity) as [string, string, number, string]
		// prefixed so the index never overwrites a request cached under the author-less identity itself
		return author ? `placeholder-alias:${JSON.stringify([remoteJid, id, fromMe, ''])}` : undefined
	} catch {
		return undefined
	}
}
