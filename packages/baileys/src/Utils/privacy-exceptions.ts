import { Boom } from '@hapi/boom'
import type { LIDMapping } from '../Types'
import type { PrivacyExceptions, PrivacyExceptionUser, WAPrivacyExceptionCategory } from '../Types/Chat'
import {
	type BinaryNode,
	getBinaryNodeChild,
	getBinaryNodeChildren,
	isHostedLidUser,
	isHostedPnUser,
	isLidUser,
	isPnUser,
	jidNormalizedUser
} from '../WABinary'

const isLid = (jid: string | undefined) => !!isLidUser(jid) || !!isHostedLidUser(jid)
const isPn = (jid: string | undefined) => !!isPnUser(jid) || !!isHostedPnUser(jid)

/** the code of an error WhatsApp answered with; a timeout or a closed connection has none */
export const refusalCode = (err: unknown): number | undefined =>
	err instanceof Boom && typeof err.data === 'number' ? err.data : undefined

/** asks for the list of one category (WASmaxPrivacyGetContactBlacklistRPC) */
export const buildPrivacyExceptionsQuery = (
	category: WAPrivacyExceptionCategory,
	addressingMode: PrivacyExceptions['addressingMode']
): BinaryNode => ({
	tag: 'privacy',
	attrs: addressingMode === 'lid' ? { addressing_mode: 'lid' } : {},
	content: [{ tag: 'list', attrs: { name: category, value: 'contact_blacklist' } }]
})

/** reads the list, and the LID and phone number pairs it names */
export const parsePrivacyExceptions = (reply: BinaryNode, category: WAPrivacyExceptionCategory) => {
	const privacy = getBinaryNodeChild(reply, 'privacy')
	if (!privacy) throw new Boom('missing privacy exceptions in query response', { statusCode: 502 })

	// WhatsApp leaves the list out when nobody was ever excluded
	const list = getBinaryNodeChild(privacy, 'list')
	const users: PrivacyExceptionUser[] = []
	const pairs: LIDMapping[] = []
	for (const { attrs } of getBinaryNodeChildren(list, 'user')) {
		const jids = [attrs.jid, attrs.lid, attrs.pn_jid]
		const lid = jids.find(isLid)
		const phoneNumber = jids.find(isPn)
		const id = lid ?? phoneNumber
		if (!id) continue

		users.push({
			id,
			...(lid && { lid }),
			...(phoneNumber && { phoneNumber }),
			...(attrs.username && { username: attrs.username })
		})
		if (lid && phoneNumber) pairs.push({ lid, pn: phoneNumber })
	}

	const exceptions: PrivacyExceptions = {
		category,
		users,
		addressingMode: privacy.attrs.addressing_mode === 'lid' ? 'lid' : 'pn',
		...(list?.attrs.dhash && { dhash: list.attrs.dhash })
	}
	return { exceptions, pairs }
}

/** checks the people of a change, and that nobody is both added and removed */
export const readPrivacyExceptionChanges = (add: string[], remove: string[]) => {
	const normalize = (jids: string[]) =>
		new Set(
			jids.map(jid => {
				const user = jidNormalizedUser(jid)
				if (!isLid(user) && !isPn(user)) throw new Boom(`Invalid jid: ${jid}`, { statusCode: 400 })
				return user
			})
		)
	const added = normalize(add)
	const removed = normalize(remove)
	return { added, removed, lids: [...added, ...removed].filter(isLid), pns: [...added, ...removed].filter(isPn) }
}

/** a person to add or remove, with both addresses when they are known */
export type PrivacyExceptionChange = PrivacyExceptionUser & { action: 'add' | 'remove' }

/**
 * Builds the change. WA Web names people by LID with their phone number, and falls back to the older form
 * without an addressing mode when one of the two is unknown for anyone (WAWebSetPrivacyJob).
 */
export const buildPrivacyExceptionsUpdate = (
	{ category, dhash }: Pick<PrivacyExceptions, 'category' | 'dhash'>,
	changes: PrivacyExceptionChange[]
): BinaryNode => {
	const byLid = changes.every(({ lid, phoneNumber }) => lid && phoneNumber)
	return {
		tag: 'privacy',
		attrs: byLid ? { addressing_mode: 'lid' } : {},
		content: [
			{
				tag: 'category',
				attrs: { name: category, value: 'contact_blacklist', dhash: dhash ?? 'none' },
				content: changes.map(
					({ action, id, lid, phoneNumber }): BinaryNode => ({
						tag: 'user',
						attrs: byLid ? { action, jid: lid!, pn_jid: phoneNumber! } : { action, jid: phoneNumber ?? id }
					})
				)
			}
		]
	}
}

/** the list after a change WhatsApp accepted */
export const applyPrivacyExceptionChanges = (
	current: PrivacyExceptionUser[],
	changes: PrivacyExceptionChange[]
): PrivacyExceptionUser[] => {
	// a number can move to someone else, so the LID decides when both have one
	const isSamePerson = (user: PrivacyExceptionUser, { id, lid, phoneNumber }: PrivacyExceptionUser) =>
		user.lid && lid
			? user.lid === lid
			: [user.id, user.lid, user.phoneNumber].some(jid => jid && [id, lid, phoneNumber].includes(jid))
	const kept = current.filter(user => !changes.some(change => isSamePerson(user, change)))
	const added = changes.flatMap(({ action, ...user }): PrivacyExceptionUser[] =>
		// someone who was already on the list keeps what the change doesn't name, such as the username
		action === 'add' ? [Object.assign({}, ...current.filter(known => isSamePerson(known, user)), user)] : []
	)
	return [...kept, ...added]
}
