import type { AccountDisclosure, AccountNotice, AccountSettings, ContactNumberChange } from '../Types'
import { AccountNoticeStage } from '../Types/AccountNotice'
import {
	type BinaryNode,
	getBinaryNodeChildren,
	isHostedPnUser,
	isLidUser,
	isPnUser,
	jidNormalizedUser
} from '../WABinary'
import { toNumber } from './generics'

/** a whole number from an attribute, or `undefined` when it is missing or malformed; zero is a value */
const readInt = (value: string | undefined): number | undefined => {
	const parsed = value ? Number(value) : NaN
	return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined
}

export type DefaultDisappearingMode = { duration: number; timestamp: number }

/** reads the timer for new chats, or `undefined` when the node only says that it changed */
export const parseDisappearingMode = (node: BinaryNode | undefined): DefaultDisappearingMode | undefined => {
	const duration = readInt(node?.attrs.duration)
	const timestamp = readInt(node?.attrs.t)
	return duration === undefined || timestamp === undefined ? undefined : { duration, timestamp }
}

/** the account settings with a new timer, or `undefined` when they already have it or a newer one */
export const withDisappearingMode = (
	settings: AccountSettings,
	{ duration, timestamp }: DefaultDisappearingMode
): AccountSettings | undefined => {
	const current = settings.defaultDisappearingMode
	const currentTimestamp = toNumber(current?.ephemeralSettingTimestamp)
	if (current && Number.isFinite(currentTimestamp)) {
		const isSame = currentTimestamp === timestamp && current.ephemeralExpiration === duration
		if (isSame || currentTimestamp > timestamp) return undefined
	}

	return {
		...settings,
		defaultDisappearingMode: { ephemeralExpiration: duration, ephemeralSettingTimestamp: timestamp }
	}
}

/** reads the `<notice>` or `<tos>` of an account_sync notification (WAWebHandleAccountSyncNotification) */
export const parseAccountNotices = (child: BinaryNode): AccountNotice[] => {
	if (child.tag === 'tos') {
		return getBinaryNodeChildren(child, 'notice').flatMap(({ attrs }) =>
			attrs.id ? [{ id: attrs.id, accepted: attrs.state !== 'false' }] : []
		)
	}

	const { id, version, t } = child.attrs
	if (!id) return []
	const stage = readInt(child.attrs.stage)
	const timestamp = readInt(t)
	return [
		{
			id,
			...(stage !== undefined && { stage, accepted: stage === AccountNoticeStage.ACCEPTED }),
			...(version && { version }),
			...(timestamp !== undefined && { timestamp })
		}
	]
}

/** reads the answer to `<get_user_disclosures>` (WASmaxUserNoticeGetDisclosuresRPC) */
export const parseAccountDisclosures = (reply: BinaryNode): AccountDisclosure[] =>
	getBinaryNodeChildren(reply, 'notice').flatMap(({ attrs }) => {
		if (!attrs.id) return []
		const stage = readInt(attrs.stage)
		const timestamp = readInt(attrs.t)
		return [
			{
				id: attrs.id,
				...(attrs.type && { type: attrs.type }),
				...(stage !== undefined && { stage }),
				...(attrs.version && { version: attrs.version }),
				...(timestamp !== undefined && { timestamp })
			}
		]
	})

/** reads the `<modify>` of a contacts notification, or `undefined` when an address is missing or malformed */
export const parseNumberChange = (modify: BinaryNode, t: string | undefined): ContactNumberChange | undefined => {
	const oldJid = jidNormalizedUser(modify.attrs.old)
	const newJid = jidNormalizedUser(modify.attrs.new)
	const isPn = (jid: string) => isPnUser(jid) || isHostedPnUser(jid)
	if (!isPn(oldJid) || !isPn(newJid)) return undefined

	const oldLid = jidNormalizedUser(modify.attrs.old_lid)
	const newLid = jidNormalizedUser(modify.attrs.new_lid)
	const timestamp = readInt(t)
	return {
		oldJid,
		newJid,
		...(isLidUser(oldLid) && { oldLid }),
		...(isLidUser(newLid) && { newLid }),
		...(timestamp !== undefined && { timestamp })
	}
}
