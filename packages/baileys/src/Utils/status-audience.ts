import { Boom } from '@hapi/boom'
import { proto } from 'protococktail'
import type { LIDMapping, StatusAudience } from '../Types'
import { isLidUser, isPnUser, jidNormalizedUser } from '../WABinary'
import { normalizeUserJid } from './user-jid'

const { AudienceType } = proto.ContextInfo.StatusAudienceMetadata
const { StatusDistributionMode } = proto.SyncActionValue.StatusPrivacyAction

/**
 * Builds the mark that shows viewers which list a status was shared with. `sendMessage()` does this for you when
 * you set `statusAudience`.
 *
 * @param audience - the list's name and emoji
 * @returns the value for `contextInfo.statusAudienceMetadata`
 */
export const getStatusAudienceMetadata = ({
	name,
	emoji
}: StatusAudience): proto.ContextInfo.IStatusAudienceMetadata => ({
	// WAWebStatusCustomListUtils.toStatusAudienceMetadata: also for the close friends list
	audienceType: AudienceType.CUSTOM_LIST,
	listName: name || undefined,
	listEmoji: emoji || undefined
})

/**
 * Checks a status audience setting before it is saved, and removes device numbers and duplicates from its JIDs.
 * `updateStatusAudience()` does this for you.
 *
 * @param setting - the setting, which can come from stored JSON
 * @returns a clean copy
 * @throws `Boom` 400 if `mode` is missing or unknown, a list has no `listId`, or no list is selected for a list mode
 */
export const normalizeStatusAudienceSetting = (
	setting: proto.SyncActionValue.IStatusPrivacyAction
): proto.SyncActionValue.IStatusPrivacyAction => {
	const cleanJids = (jids: string[] | null | undefined) => [
		...new Set((jids ?? []).map(jid => jidNormalizedUser(jid)).filter(Boolean))
	]
	const action = proto.SyncActionValue.StatusPrivacyAction.fromObject({ ...setting })
	const { mode } = action
	if (typeof mode !== 'number' || !(mode in StatusDistributionMode)) {
		throw new Boom('A status audience needs a valid mode', { statusCode: 400 })
	}

	if (action.customLists.some(list => !list.listId)) {
		throw new Boom('Every custom list needs a listId', { statusCode: 400 })
	}

	const usesList = mode === StatusDistributionMode.CUSTOM_LIST || mode === StatusDistributionMode.CLOSE_FRIENDS
	if (usesList && !action.customLists.some(list => list.isSelected)) {
		throw new Boom('Select a custom list with isSelected to use this mode', { statusCode: 400 })
	}

	action.userJid = cleanJids(action.userJid)
	action.customLists = action.customLists.map(list =>
		proto.SyncActionValue.StatusPrivacyAction.CustomList.fromObject({ ...list, userJid: cleanJids(list.userJid) })
	)
	return action
}

/** Local inputs for previewing a status audience. No contacts are fetched. */
export type StatusAudienceOptions = {
	/** Confirm that the setting, address book and identity mappings are current. */
	isCurrent: boolean
	/** Address book contacts eligible for statuses, excluding yourself. */
	contacts?: readonly string[]
	/** Required for contacts, exclusions and custom lists. */
	contactsComplete?: boolean
	/** A current phone number to LID pair for every phone number in use. */
	mappings?: readonly LIDMapping[]
	/** Limit the result to these people. An empty list allows nobody. */
	recipients?: readonly string[]
}

/**
 * Resolves the account's latest status preference to a preview for `statusJidList`.
 * Recompute after changes. Save the original recipients separately for revocation.
 *
 * @param setting - the full statusPrivacy value from settings.update
 * @param options - current contacts, aliases and any narrower recipient list
 * @returns unique LIDs, possibly none
 * @throws `Boom` if the snapshot is stale, incomplete or ambiguous
 */
export const resolveStatusAudience = (
	setting: proto.SyncActionValue.IStatusPrivacyAction,
	options: StatusAudienceOptions
): string[] => {
	if (options?.isCurrent !== true)
		throw new Boom('Refresh the status audience before resolving it', { statusCode: 409 })
	const invalid = () => new Boom('Incomplete or ambiguous status audience', { statusCode: 400 })
	const normalize = (jid: string) => {
		const id = normalizeUserJid(jid)
		if (!id) throw invalid()
		return id
	}

	const aliases = new Map<string, string>()
	for (const pair of options.mappings ?? []) {
		const pn = normalize(pair.pn)
		const lid = normalize(pair.lid)
		if (
			!isPnUser(pn) ||
			!isLidUser(lid) ||
			(aliases.has(pn) && aliases.get(pn) !== lid) ||
			(aliases.has(lid) && aliases.get(lid) !== pn)
		)
			throw invalid()
		aliases.set(pn, lid)
		aliases.set(lid, pn)
	}

	const resolve = (jids?: readonly string[] | null) => {
		if (!Array.isArray(jids)) throw invalid()
		const result = new Set<string>()
		for (const jid of jids) {
			const id = normalize(jid)
			const lid = isLidUser(id) ? id : aliases.get(id)
			if (!lid) throw invalid()
			result.add(lid)
		}

		return result
	}

	const contacts = () => {
		if (options.contactsComplete !== true) throw invalid()
		return resolve(options.contacts)
	}

	let audience: Set<string>
	switch (setting?.mode) {
		case StatusDistributionMode.ALLOW_LIST:
			audience = resolve(setting.userJid)
			break
		case StatusDistributionMode.CONTACTS:
			audience = contacts()
			break
		case StatusDistributionMode.DENY_LIST:
			audience = contacts()
			for (const lid of resolve(setting.userJid)) audience.delete(lid)
			break
		case StatusDistributionMode.CLOSE_FRIENDS:
		case StatusDistributionMode.CUSTOM_LIST: {
			const selected = setting.customLists?.filter(list => list.isSelected === true)
			const list = selected?.[0]
			if (
				!list?.listId ||
				selected?.length !== 1 ||
				(setting.mode === StatusDistributionMode.CLOSE_FRIENDS && list.listId !== 'close_friends')
			)
				throw invalid()
			const eligible = contacts()
			audience = resolve(list.userJid)
			for (const lid of audience) if (!eligible.has(lid)) audience.delete(lid)
			break
		}

		default:
			throw invalid()
	}

	if (options.recipients !== undefined) {
		const requested = resolve(options.recipients)
		return [...audience].filter(lid => requested.has(lid))
	}

	return [...audience]
}
