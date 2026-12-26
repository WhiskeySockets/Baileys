import { md5 } from '../Utils/crypto'
import {
	type BinaryNode,
	type FullJid,
	getBinaryNodeChild,
	getBinaryNodeChildren,
	jidDecode,
	jidEncode
} from '../WABinary'

// Hosted devices share their account's roster. A phone number and a LID
// with the same digits belong to separate namespaces.
export const deviceCacheKey = ({ user, server }: FullJid) =>
	jidEncode(
		user,
		server === 'hosted.lid' ? 'lid' : server === 'hosted' || server === 'c.us' ? 's.whatsapp.net' : server
	)

export const matchesDeviceRoster = (key: string, devices: FullJid[]) =>
	Array.isArray(devices) && devices.every(device => device && deviceCacheKey(device) === key)

/** The hash that stands for a contact in some notifications (WAWebApiContact.getContactHash) */
export const contactHash = (user: string) =>
	Buffer.from(md5(Buffer.from(`${user}WA_ADD_NOTIF`)))
		.subarray(0, 3)
		.toString('base64')

/** An IQ-wide 406 identifies removed devices only for an all-companion request (WAWebManageE2ESessionsJob). */
export function refusedCompanionRosters(
	wireJids: string[],
	mapped: { pn: string; lid: string }[],
	response?: BinaryNode
) {
	const refused = new Set<string>()
	if (response) {
		for (const user of getBinaryNodeChildren(getBinaryNodeChild(response, 'list'), 'user')) {
			if (user.attrs.jid && getBinaryNodeChild(user, 'error')?.attrs.code === '406') refused.add(user.attrs.jid)
		}
	}

	const keys = new Set<string>()
	for (const jid of wireJids) {
		if (response && !refused.has(jid)) continue
		const device = jidDecode(jid)
		if (!device?.device || device.device < 0) {
			if (!response) return []
			continue
		}

		keys.add(deviceCacheKey(device))
		if (!response) refused.add(jid)
	}

	// The roster may be cached by phone number even though we requested the keys by LID.
	for (const { pn, lid } of mapped) {
		const device = jidDecode(pn)
		if (device?.device && refused.has(lid)) keys.add(deviceCacheKey(device))
	}

	return [...keys]
}
