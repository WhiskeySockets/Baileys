import NodeCache from '@cacheable/node-cache'
import type { PossiblyExtendedCacheStore } from '../Types'
import { md5 } from '../Utils/crypto'
import type { ILogger } from '../Utils/logger'
import { TtlCache } from '../Utils/ttl-cache'
import {
	type BinaryNode,
	type FullJid,
	getBinaryNodeChild,
	getBinaryNodeChildren,
	isJidMetaAI,
	jidDecode,
	jidEncode,
	jidNormalizedUser,
	type JidWithDevice
} from '../WABinary'

/** Device info with wire JID. */
export type DeviceWithJid = JidWithDevice & {
	jid: string
}

const cacheServer = (server: FullJid['server']) =>
	server === 'hosted.lid' ? 'lid' : server === 'hosted' || server === 'c.us' ? 's.whatsapp.net' : server

// Hosted devices share their account's roster. A phone number and a LID
// with the same digits belong to separate namespaces.
export const deviceCacheKey = ({ user, server }: FullJid) => jidEncode(user, cacheServer(server))

/** The same as `deviceCacheKey(device) === key`, without a new string for each device of a large group */
const hasCacheKey = (device: FullJid, key: string) => {
	const rawUser = device.user
	const user = typeof rawUser === 'string' ? rawUser : String(rawUser || '')
	const rawServer = cacheServer(device.server)
	const server = typeof rawServer === 'string' ? rawServer : String(rawServer)
	const { length } = user
	return (
		key.length === length + 1 + server.length &&
		key.charCodeAt(length) === 64 &&
		key.startsWith(user) &&
		key.endsWith(server)
	)
}

export const matchesDeviceRoster = (key: string, devices: FullJid[]) => {
	if (!Array.isArray(devices)) return false
	for (let i = 0; i < devices.length; i++) {
		const device = devices[i]
		if (!device || !hasCacheKey(device, key)) return false
	}

	return true
}

/** A plain phone number or LID is its own cache key */
const isPlainUser = (jid: string): boolean => {
	const at = jid.indexOf('@')
	if (at <= 0) return false
	const restLen = jid.length - at
	if (restLen === 4) {
		if (!jid.endsWith('@lid')) return false
	} else if (restLen === 15) {
		if (!jid.endsWith('@s.whatsapp.net')) return false
	} else {
		return false
	}

	for (let i = 0; i < at; i++) {
		const c = jid.charCodeAt(i)
		if (c < 48 || c > 57) return false
	}

	return true
}

/**
 * Finds the devices that need no query: explicit devices and bots first, then the cached rosters.
 *
 * @returns the devices, and the users to ask WhatsApp about
 */
export const resolveCachedDevices = async (
	jids: string[],
	useCache: boolean,
	cache: PossiblyExtendedCacheStore | NodeCache<FullJid[]>,
	logger: ILogger
) => {
	const deviceResults: DeviceWithJid[] = []
	const users: string[] = []
	const keys: string[] = []
	for (const jid of jids) {
		// apps can pass a list with gaps, which are skipped
		if (typeof jid === 'string' && isPlainUser(jid)) {
			users.push(jid)
			keys.push(jid)
			continue
		}

		const decoded = jidDecode(jid)
		if (!decoded) continue
		const { user, device } = decoded
		if (user && device !== undefined && device >= 0) {
			deviceResults.push({ user, device, jid })
		} else if (user && isJidMetaAI(jid)) {
			// A bot has no device list (its usync query is empty); it is addressed directly
			deviceResults.push({ user, device: 0, jid: jidNormalizedUser(jid) })
		} else {
			users.push(jidNormalizedUser(jid))
			keys.push(deviceCacheKey(decoded))
		}
	}

	if (!useCache || !users.length) return { deviceResults, toFetch: users }

	const toFetch: string[] = []
	// NodeCache and TtlCache answer at once; their mget only collects what get returns
	const isSyncCache =
		(cache instanceof NodeCache && cache.mget === NodeCache.prototype.mget) ||
		(cache instanceof TtlCache && cache.mget === TtlCache.prototype.mget)
	const rosters = cache.mget && !isSyncCache ? ((await cache.mget<FullJid[]>(keys)) ?? {}) : undefined
	for (let i = 0; i < keys.length; i++) {
		const key = keys[i]!
		let devices: FullJid[] | undefined
		if (rosters) {
			devices = rosters[key]
		} else {
			// Avoid per-key `await` microtasks when the cache answers synchronously (e.g. TtlCache, NodeCache)
			const raw = cache.get<FullJid[]>(key)
			devices =
				raw && typeof (raw as PromiseLike<FullJid[] | undefined>).then === 'function'
					? await raw
					: (raw as FullJid[] | undefined)
		}

		if (!devices || !matchesDeviceRoster(key, devices)) {
			toFetch.push(users[i]!)
			continue
		}

		for (const device of devices) {
			// the JID of a phone is the key itself
			const isKey = !device.device && cacheServer(device.server) === device.server
			deviceResults.push({ ...device, jid: isKey ? key : jidEncode(device.user, device.server, device.device) })
		}

		if (logger.level === 'trace') logger.trace({ key }, 'using cache for devices')
	}

	return { deviceResults, toFetch }
}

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
