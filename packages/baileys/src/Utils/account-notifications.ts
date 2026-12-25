import type { ContactNumberChange } from '../Types'
import { type BinaryNode, isHostedPnUser, isLidUser, isPnUser, jidNormalizedUser } from '../WABinary'

/** a whole number from an attribute, or `undefined` when it is missing or malformed; zero is a value */
const readInt = (value: string | undefined): number | undefined => {
	const parsed = value ? Number(value) : NaN
	return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined
}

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
