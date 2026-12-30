import type { GroupMetadata, UsernameUpdate, WAMessageKey } from '../Types'
import { isHostedLidUser, isLidUser } from '../WABinary'

// Rules from WAWebUsernameValidationUtils.validateUsernameLocally. The length bounds are the
// defaults of the username_min_length and username_max_length AB props (WAWebABPropsConfigs).
const USERNAME_MIN_LENGTH = 3
export const USERNAME_MAX_LENGTH = 35
const DOMAIN_SUFFIXES = [
	'.com',
	'.org',
	'.net',
	'.int',
	'.edu',
	'.gov',
	'.mil',
	'.arpa',
	'.html',
	'.htm',
	'.txt',
	'.xml'
]
const RESERVED_WORDS = ['whatsapp', 'instagram', 'facebook', 'oculus']

// Default of the username_key_regex AB prop (WAWebUsernameTypes.isUsernameKey)
const USERNAME_KEY_REGEX = /^([0-9]{4}|[A-Z0-9]{6})$/

/** Why WhatsApp doesn't accept a username. */
export type UsernameValidationError =
	| 'INVALID_CHARACTER'
	| 'INVALID_LENGTH'
	| 'INVALID_NO_LETTERS'
	| 'INVALID_PERIODS'
	| 'INVALID_DOMAIN_SUFFIX'
	| 'INVALID_WWW_PREFIX'
	| 'INVALID_WORD'

/**
 * Checks a username like WhatsApp Web does before sending it.
 *
 * @param username - the username, without `@`
 * @returns the first rule it breaks, or `undefined` if it is fine
 */
export const validateUsername = (username: string): UsernameValidationError | undefined => {
	const lower = username.toLowerCase()
	if (!/^[a-zA-Z0-9_.]*$/.test(username)) {
		return 'INVALID_CHARACTER'
	}

	if (username.length < USERNAME_MIN_LENGTH || username.length > USERNAME_MAX_LENGTH) {
		return 'INVALID_LENGTH'
	}

	if (!/[a-zA-Z]/.test(username)) {
		return 'INVALID_NO_LETTERS'
	}

	if (username.startsWith('.') || username.endsWith('.') || username.includes('..')) {
		return 'INVALID_PERIODS'
	}

	if (lower.startsWith('www.')) {
		return 'INVALID_WWW_PREFIX'
	}

	if (DOMAIN_SUFFIXES.some(suffix => lower.endsWith(suffix))) {
		return 'INVALID_DOMAIN_SUFFIX'
	}

	if (RESERVED_WORDS.some(word => lower.includes(word))) {
		return 'INVALID_WORD'
	}
}

/**
 * Tells whether text looks like a username PIN: four digits, or six capital letters and digits.
 *
 * @param key - the text
 * @returns whether it does
 */
export const isUsernameKey = (key: string) => USERNAME_KEY_REGEX.test(key)

/**
 * Removes the `@` in front of a username. WhatsApp shows it but doesn't send it.
 *
 * @param username - the username
 * @returns the username without `@`
 */
export const normalizeUsername = (username: string) => (username.startsWith('@') ? username.slice(1) : username)

const preferLid = (jid: string | null | undefined, alt: string | null | undefined) =>
	isLidUser(alt ?? undefined) || isHostedLidUser(alt ?? undefined) ? alt : jid

/**
 * Reads the usernames in a message key.
 *
 * @param key - the key
 * @returns each username with its LID, or with its phone number JID if the key has no LID
 */
export const getMessageKeyUsernames = (key: WAMessageKey): UsernameUpdate[] => [
	{ id: preferLid(key.remoteJid, key.remoteJidAlt), username: key.remoteJidUsername },
	{ id: preferLid(key.participant, key.participantAlt), username: key.participantUsername }
]

/**
 * Reads the usernames in a group's metadata: of its members, its creator, and who last changed the name and
 * description.
 *
 * @param metadata - the metadata
 * @returns each username with its JID
 */
export const getGroupMetadataUsernames = (metadata: GroupMetadata): UsernameUpdate[] => [
	{ id: metadata.owner, username: metadata.ownerUsername },
	{ id: metadata.subjectOwner, username: metadata.subjectOwnerUsername },
	{ id: metadata.descOwner, username: metadata.descOwnerUsername },
	...metadata.participants.map(({ id, lid, username }) => ({ id: preferLid(id, lid), username }))
]
