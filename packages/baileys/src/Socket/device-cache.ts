import NodeCache from '@cacheable/node-cache'
import type { PossiblyExtendedCacheStore } from '../Types'
import { md5 } from '../Utils/crypto'
import type { ILogger } from '../Utils/logger'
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
	const user = String(device.user || '')
	const server = String(cacheServer(device.server))
	const { length } = user
	return (
		key.length === length + 1 + server.length && key[length] === '@' && key.startsWith(user) && key.endsWith(server)
	)
}

export const matchesDeviceRoster = (key: string, devices: FullJid[]) =>
	Array.isArray(devices) && devices.every(device => device && hasCacheKey(device, key))

/** A plain phone number or LID is its own cache key */
const plainUser = /^\d+@(?:lid|s\.whatsapp\.net)$/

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
		if (plainUser.test(jid)) {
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
	// NodeCache answers at once, and its own mget only collects what get returns
	const isSync = cache instanceof NodeCache && cache.mget === NodeCache.prototype.mget
	const rosters = cache.mget && !isSync ? ((await cache.mget<FullJid[]>(keys)) ?? {}) : undefined
	for (let i = 0; i < keys.length; i++) {
		const key = keys[i]!
		const devices = rosters ? rosters[key] : isSync ? cache.get(key) : await cache.get<FullJid[]>(key)
		if (!devices || !matchesDeviceRoster(key, devices)) {
			toFetch.push(users[i]!)
			continue
		}

		for (const device of devices) {
			// the JID of a phone is the key itself
			const isKey = !device.device && cacheServer(device.server) === device.server
			deviceResults.push({ ...device, jid: isKey ? key : jidEncode(device.user, device.server, device.device) })
		}

		if (logger.level === 'trace') logger.trace({ count: devices.length }, 'using cache for devices')
	}

	return { deviceResults, toFetch }
}

/** Keeps track of the device queries that are not answered yet, as an answer can be older than a change we hear of */
export const makeDeviceLookups = () => {
	const pending = new Set<{ keys: string[]; changed: Set<string> }>()
	return {
		/** @returns the lists that change until `end` is called */
		start: (users: string[]) => {
			const lookup = {
				keys: users.map(jid => (plainUser.test(jid) ? jid : deviceCacheKey(jidDecode(jid)!))),
				changed: new Set<string>()
			}
			pending.add(lookup)
			return { changed: lookup.changed, end: () => pending.delete(lookup) }
		},
		/** Call it in the lock of the cached lists, also when none is cached */
		markChanged: (keys: Iterable<string>) => {
			if (!pending.size) return
			for (const key of keys) {
				for (const { changed } of pending) changed.add(key)
			}
		},
		/** The keys of the lists that are being looked up */
		keys: () => [...pending].flatMap(({ keys }) => keys)
	}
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
