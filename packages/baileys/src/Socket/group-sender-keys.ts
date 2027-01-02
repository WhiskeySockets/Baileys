import { parseAddress, senderKeyId } from 'libsignal'
import { hasConflictingRows } from '../Signal/lid-mapping'
import type { SignalKeyStoreWithTransaction } from '../Types'
import type { SignalRepositoryWithLIDStore } from '../Types/Signal'
import { OnDemandLRU } from '../Utils/bounded-lru'
import { describeError } from '../Utils/describe-error'
import type { ILogger } from '../Utils/logger'
import {
	isHostedLidUser,
	isHostedPnUser,
	isJidGroup,
	isLidUser,
	isPnUser,
	jidDecode,
	jidEncode,
	jidNormalizedUser
} from '../WABinary'

const MAX_TRACKED_USERS = 10_000

const isLid = (jid: string) => !!isLidUser(jid) || !!isHostedLidUser(jid)
const isPn = (jid: string) => !!isPnUser(jid) || !!isHostedPnUser(jid)
/** whether both the PN and the LID of a user are in the set */
const isMapped = (users: Set<string>) => [...users].some(isLid) && [...users].some(isPn)
const noop = () => {}

const runDirect = (work: () => Promise<void>) => work()

/** With a LID layout, other accounts can replace a LID, also in another process. So the store is asked, not a cache. */
const readPairs = async (keys: SignalKeyStoreWithTransaction, users: string[]) => {
	const ids = users.map(jid => `${jidDecode(jid)!.user}${isLid(jid) ? '_reverse' : ''}`)
	const stored = await keys.get('lid-mapping', ids)
	return users.flatMap((jid, i) => {
		const alternate = stored[ids[i]!]
		if (!alternate) return []

		return [
			isLid(jid)
				? { pn: jidEncode(alternate, 's.whatsapp.net'), lid: jid }
				: { pn: jid, lid: jidEncode(alternate, 'lid') }
		]
	})
}

/**
 * The devices that were sent our current key. With `false` the next message sends it to the device again, which can
 * have it all the same, so the key is replaced for it like for the others (WAWebApiParticipantStore.markForgetSenderKey).
 */
type SenderKeyMemory = { [deviceJid: string]: boolean }

export type GroupSenderKeysOptions = {
	keys: SignalKeyStoreWithTransaction
	signalRepository: SignalRepositoryWithLIDStore
	logger: ILogger
	/** our own device JIDs, as PN and LID */
	getOwnJids: () => string[]
	/** runs work for a group one at a time, in order with the messages sent to it */
	runForGroup: (groupJid: string, work: () => Promise<void>) => Promise<void>
}

/**
 * Replaces our sender key in a group when someone who holds it should not read later messages with it,
 * or can't anymore: they left, removed the device, or reinstalled WhatsApp. The next message to the group
 * then creates a new key and sends it to every device.
 */
export const makeGroupSenderKeys = ({
	keys,
	signalRepository,
	logger,
	getOwnJids,
	runForGroup
}: GroupSenderKeysOptions) => {
	// which groups each user holds our key in, so that a change of one user does not read the memory of every group
	const groupsByUser = new Map<string, Set<string>>()
	const usersByGroup = new Map<string, Set<string>>()
	/** groups whose memory changed since the start. The store may still list their older memory */
	const changedGroups = new Set<string>()
	let loading: Promise<void> | undefined
	/**
	 * When each device last changed (`undefined` is every device of the user), as a count of all changes.
	 * A send checks the changes since the previous send, in case the index missed the group: the store
	 * can't list its groups, failed, or a message was being sent at the same time.
	 */
	const userChanges = new OnDemandLRU<string, Map<number | undefined, number>>(MAX_TRACKED_USERS, {
		dispose: (changes, _, reason) => {
			if (reason === 'evict') lastDroppedChange = Math.max(lastDroppedChange, ...changes.values())
		}
	})
	let changeCount = 0
	/** the newest change we no longer have details of. Groups last checked before it get a new key */
	let lastDroppedChange = 0
	/** changed users we know only the PN or only the LID of, while a group may list them under the other one */
	const unmappedUsers = new OnDemandLRU<string, Set<number | undefined>>(MAX_TRACKED_USERS, {
		dispose: (_, __, reason) => {
			if (reason === 'evict') lastDroppedChange = ++changeCount
		}
	})
	const checkedChanges = new Map<string, number>()
	/** groups whose key must be replaced before the next message, e.g. because the store failed to save a change */
	const unsavedGroups = new Set<string>()
	const communityAnnounceGroups = new Set<string>()
	/** by group, the members who left while we knew only one of their addresses */
	const unmappedDepartures = new OnDemandLRU<string, Set<string>>(MAX_TRACKED_USERS, {
		dispose: (_, groupJid, reason) => {
			if (reason === 'evict') unsavedGroups.add(groupJid)
		}
	})
	const tracking = keys.lidLayout
		? makeLidLayoutTracking(keys.lidLayout, {
				getChangeCount: () => changeCount,
				getLastDroppedChange: () => lastDroppedChange,
				checkedChanges,
				unsavedGroups,
				unmappedDepartures
			})
		: undefined

	const setGroup = (groupJid: string, memory: SenderKeyMemory | null | undefined) => {
		for (const user of usersByGroup.get(groupJid) ?? []) {
			const groups = groupsByUser.get(user)
			groups?.delete(groupJid)
			if (!groups?.size) groupsByUser.delete(user)
		}

		usersByGroup.delete(groupJid)
		const users = new Set<string>()
		for (const deviceJid of Object.keys(memory ?? {})) {
			const user = jidNormalizedUser(deviceJid)
			if (!user) continue
			users.add(user)
			const groups = groupsByUser.get(user)
			if (groups) groups.add(groupJid)
			else groupsByUser.set(user, new Set([groupJid]))
		}

		if (users.size) usersByGroup.set(groupJid, users)
	}

	/** call once a change of a group's `sender-key-memory` is saved */
	const onMemoryChanged = (groupJid: string, memory: SenderKeyMemory | null) => {
		if (!isJidGroup(groupJid)) return
		changedGroups.add(groupJid)
		setGroup(groupJid, memory)
		tracking?.onMemoryChanged(groupJid, memory)
	}

	const onMemoryRead = (groupJid: string, memory: SenderKeyMemory | undefined) => {
		if (isJidGroup(groupJid) && !changedGroups.has(groupJid)) setGroup(groupJid, memory)
	}

	const loadAll = async () => {
		if (keys.list) {
			for await (const [groupJid, memory] of keys.list('sender-key-memory')) onMemoryRead(groupJid, memory)
		} else if (keys.listIds) {
			for await (const groupJid of keys.listIds('sender-key-memory')) {
				const { [groupJid]: memory } = await keys.get('sender-key-memory', [groupJid])
				onMemoryRead(groupJid, memory)
			}
		}
	}

	const ensureLoaded = () =>
		(loading ??= loadAll().catch(error => {
			loading = undefined // try again next time
			throw error
		}))

	/** every known PN and LID of the given JIDs */
	const resolveUsers = async (jids: string[]) => {
		const users = new Set<string>()
		const { lidMapping } = signalRepository
		for (const jid of jids) {
			const user = jidNormalizedUser(jid)
			if (!user || users.has(user)) continue
			users.add(user)
			try {
				if (tracking) {
					for (const { pn, lid } of await readPairs(keys, [user])) users.add(pn).add(lid)
					continue
				}

				const alternate =
					isLidUser(user) || isHostedLidUser(user)
						? await lidMapping.getPNForLID(user)
						: isPnUser(user)
							? await lidMapping.getLIDForPN(user, { useUSync: false })
							: null
				if (alternate) users.add(jidNormalizedUser(alternate))
			} catch (err) {
				logger.warn({ err: describeError(err), server: jidDecode(user)?.server }, 'failed to map a group member')
				logger.debug({ jid: user }, 'group member mapping target')
			}
		}

		return users
	}

	const readMemory = async (groupJid: string): Promise<SenderKeyMemory | undefined> =>
		(await keys.get('sender-key-memory', [groupJid]))[groupJid]

	/** Only call this while no message to the group is being sent */
	const rotateNow = async (
		groupJid: string,
		shouldRotate: (memory: SenderKeyMemory | undefined) => boolean,
		reason: Record<string, unknown>
	) => {
		const rotated = await keys.transaction(async () => {
			if (!shouldRotate(await readMemory(groupJid))) return false
			logger.debug({ groupJid, ...reason }, 'replacing our group sender key')
			const ownKeys: { [id: string]: null } = {}
			for (const jid of getOwnJids()) {
				ownKeys[senderKeyId(groupJid, parseAddress(signalRepository.jidToSignalProtocolAddress(jid)))] = null
			}

			await keys.set({ 'sender-key-memory': { [groupJid]: null }, 'sender-key': ownKeys })
			return true
		}, `sender-key-memory:${groupJid}`)
		if (rotated) {
			unsavedGroups.delete(groupJid)
			unmappedDepartures.delete(groupJid)
			tracking?.onRotated(groupJid)
			onMemoryChanged(groupJid, null)
		}
	}

	const rotateIf = (...args: Parameters<typeof rotateNow>) =>
		runForGroup(args[0], async () => {
			try {
				await rotateNow(...args)
			} catch (error) {
				unsavedGroups.add(args[0])
				throw error
			}
		})

	/** The next message gives these users our current key again. Only call this while no message to the group is being sent */
	const forgetNow = async (groupJid: string, users: Set<string>) => {
		const kept = await keys.transaction(async () => {
			const memory = await readMemory(groupJid)
			if (!wasSentKey(memory, users)) return
			const next = Object.fromEntries(Object.entries(memory!).filter(([jid]) => !users.has(jidNormalizedUser(jid))))
			await keys.set({ 'sender-key-memory': { [groupJid]: next } })
			return next
		}, `sender-key-memory:${groupJid}`)
		if (kept) onMemoryChanged(groupJid, kept)
	}

	const wasSentKey = (memory: SenderKeyMemory | undefined, users: Set<string>, device?: number) =>
		Object.keys(memory ?? {}).some(
			jid => users.has(jidNormalizedUser(jid)) && (device === undefined || (jidDecode(jid)?.device ?? 0) === device)
		)

	const recordChange = (user: string, devices: Iterable<number | undefined>) => {
		const changes = userChanges.get(user) ?? new Map<number | undefined, number>()
		for (const device of devices) changes.set(device, changeCount)
		userChanges.set(user, changes)
	}

	/** records the changes of users whose other address we learned in the meantime */
	const resolveUnmappedUsers = async () => {
		if (!unmappedUsers.size) return
		const users = [...unmappedUsers.keys()]
		const { lidMapping } = signalRepository
		try {
			const pairs = tracking
				? [await readPairs(keys, users)]
				: await Promise.all([
						lidMapping.getLIDsForPNs(users.filter(isPn), { useUSync: false }),
						lidMapping.getPNsForLIDs(users.filter(isLid))
					])
			for (const { pn, lid } of pairs.flatMap(found => found ?? [])) {
				const mapped = [jidNormalizedUser(pn), jidNormalizedUser(lid)]
				const devices = mapped.flatMap(user => [...(unmappedUsers.get(user) ?? [])])
				if (!devices.length) continue
				changeCount++
				for (const user of mapped) {
					recordChange(user, devices)
					unmappedUsers.delete(user)
				}
			}
		} catch (err) {
			logger.warn({ err: describeError(err) }, 'failed to map changed group members, trying again on the next send')
		}
	}

	/** handles the members who left this group and whose other address we learned in the meantime */
	const resolveUnmappedDepartures = async (groupJid: string) => {
		const departures = unmappedDepartures.get(groupJid)
		for (const user of [...(departures ?? [])]) {
			const users = await resolveUsers([user])
			if (!isMapped(users)) continue
			if (communityAnnounceGroups.has(groupJid)) await forgetNow(groupJid, users)
			else await rotateNow(groupJid, memory => wasSentKey(memory, users), { jids: [...users] })
			departures!.delete(user)
		}

		if (!departures?.size) unmappedDepartures.delete(groupJid)
	}

	/** The devices that have our key, read to send a message to the group. This is the stored object: do not change it */
	const getMemoryForSend = async (groupJid: string): Promise<Readonly<SenderKeyMemory>> => {
		await resolveUnmappedUsers()
		await resolveUnmappedDepartures(groupJid)
		// changes that come in from here on are checked by the next send
		const count = changeCount
		const lastCheck = checkedChanges.get(groupJid) ?? 0
		if (unsavedGroups.has(groupJid)) {
			await rotateNow(groupJid, () => true, { unsaved: true })
		} else if (count > lastCheck) {
			const hasChanged = (deviceJid: string) => {
				if (lastDroppedChange > lastCheck) return true
				const changes = userChanges.get(jidNormalizedUser(deviceJid))
				const device = jidDecode(deviceJid)?.device ?? 0
				return Math.max(changes?.get(undefined) ?? 0, changes?.get(device) ?? 0) > lastCheck
			}

			await rotateNow(groupJid, memory => Object.keys(memory ?? {}).some(hasChanged), { missed: true })
		}

		const memory = await readMemory(groupJid)
		checkedChanges.set(groupJid, count)
		onMemoryRead(groupJid, memory)
		return memory ?? {}
	}

	/** call when devices got our key but that could not be saved: nobody would know to replace it when they leave */
	const replaceBeforeNextSend = (groupJid: string) => {
		if (isJidGroup(groupJid)) unsavedGroups.add(groupJid)
	}

	/** remembers the group type, which a notification does not include */
	const setCommunityAnnounce = (groupJid: string, isCommunityAnnounce: boolean) => {
		if (isCommunityAnnounce) communityAnnounceGroups.add(groupJid)
		else communityAnnounceGroups.delete(groupJid)
	}

	/**
	 * Replaces the key in every group where the user has it on `device`, or on any device if it's omitted
	 * (WAWebAdvUpdateParticipantApi.updateGroupParticipantsInTransaction).
	 */
	const rotateForUser = async (jids: string[], device?: number) => {
		const users = await resolveUsers(jids)
		const change = ++changeCount
		for (const user of users) recordChange(user, [device])
		if (!isMapped(users)) {
			tracking?.markUnchecked()
			for (const user of users) {
				unmappedUsers.set(user, (unmappedUsers.get(user) ?? new Set()).add(device))
				if (!hasConflictingRows(signalRepository.lidMapping, user)) continue
				// any group can list them under an address that we don't know, so each one gets a new key
				lastDroppedChange = change
				// With the answer of WhatsApp, later changes are clear again. Nothing waits for it.
				if (isPn(user)) {
					signalRepository.lidMapping.getLIDForPN(user).catch(err => {
						logger.warn(
							{ err: describeError(err), server: jidDecode(user)?.server },
							'failed to look up the LID of a changed group member'
						)
						logger.debug({ jid: user }, 'changed group member LID lookup target')
					})
				}
			}
		}

		try {
			await ensureLoaded()
		} catch (err) {
			tracking?.markUnchecked()
			logger.warn({ err }, 'failed to list the groups that have our sender key, checking them on the next send')
		}

		const groups = new Set([...users].flatMap(user => [...(groupsByUser.get(user) ?? [])]))
		for (const groupJid of groups) {
			try {
				// a message sent in the meantime may have replaced the key already
				const isPending = () => (checkedChanges.get(groupJid) ?? 0) < change
				await rotateIf(groupJid, memory => isPending() && wasSentKey(memory, users, device), { jids, device })
			} catch (err) {
				logger.warn({ err: describeError(err) }, 'failed to replace our group sender key')
				logger.debug({ groupJid }, 'group sender key rotation target')
			}
		}
	}

	/**
	 * Replaces the key of one group if any of these participants has it (WAWebDBGroupParticipantHelpers.removeParticipantInfo).
	 * Community announcement groups are too large for that, so there only the participants are forgotten (removeParticipantInfoCAG).
	 */
	const rotateForParticipants = async (groupJid: string, jids: string[]) => {
		const members = await Promise.all(jids.map(jid => resolveUsers([jid])))
		const users = new Set(members.flatMap(member => [...member]))
		// our own devices may not be listed. If we left, start with a new key when we are back
		const isMe = getOwnJids().some(jid => users.has(jidNormalizedUser(jid)))
		// they can have the key under an address that we don't know
		let isUnsure = false
		for (const member of isMe ? [] : members) {
			if (isMapped(member)) continue
			isUnsure ||= [...member].some(user => hasConflictingRows(signalRepository.lidMapping, user))
			const departures = unmappedDepartures.get(groupJid) ?? new Set<string>()
			for (const user of member) departures.add(user)
			unmappedDepartures.set(groupJid, departures)
		}

		if (communityAnnounceGroups.has(groupJid) && !isMe) {
			await runForGroup(groupJid, () => forgetNow(groupJid, users))
			return
		}

		await rotateIf(
			groupJid,
			memory => isMe || wasSentKey(memory, users) || (isUnsure && Object.keys(memory ?? {}).length > 0),
			{ jids }
		)
	}

	/**
	 * Whether a device was sent our current key, so that a resent message may carry it again. Someone who left can
	 * still ask for an older message. A member who doesn't have the key yet gets it with the next message to the group.
	 */
	const hasCurrentKey = async (groupJid: string, deviceJid: string) => {
		const memory = await readMemory(groupJid)
		const holders = Object.fromEntries(Object.entries(memory ?? {}).filter(([, hasKey]) => hasKey))
		return wasSentKey(holders, await resolveUsers([deviceJid]), jidDecode(deviceJid)?.device ?? 0)
	}

	/** Always replaces the key of one group, e.g. after a member changed their number */
	const rotateGroup = (groupJid: string) => rotateIf(groupJid, () => true, {})

	if (!tracking) {
		return {
			resolveUsers,
			getMemoryForSend,
			hasCurrentKey,
			replaceBeforeNextSend,
			startDelivery: noop,
			endDelivery: noop,
			onDevicesForgotten: noop,
			track: runDirect,
			setCommunityAnnounce,
			rotateForUser,
			rotateForParticipants,
			rotateGroup,
			onMemoryChanged
		}
	}

	return {
		resolveUsers,
		getMemoryForSend,
		hasCurrentKey,
		replaceBeforeNextSend,
		startDelivery: tracking.startDelivery,
		endDelivery: tracking.endDelivery,
		onDevicesForgotten: tracking.onDevicesForgotten,
		track: tracking.track,
		setCommunityAnnounce,
		rotateForUser: tracking.tracked(rotateForUser),
		rotateForParticipants: tracking.tracked(rotateForParticipants),
		rotateGroup: tracking.tracked(rotateGroup),
		onMemoryChanged
	}
}

function makeLidLayoutTracking(
	lidLayout: NonNullable<SignalKeyStoreWithTransaction['lidLayout']>,
	state: {
		getChangeCount: () => number
		getLastDroppedChange: () => number
		checkedChanges: Map<string, number>
		unsavedGroups: Set<string>
		unmappedDepartures: OnDemandLRU<string, Set<string>>
	}
) {
	/** by group, how many times devices got our key, or may have, without that being saved */
	const deliveries = new Map<string, number>()
	/** changes that are being handled */
	let running = 0
	/** whether a change can concern a group that isn't known here. Each group is checked when a message is sent to it */
	let hasUncheckedGroups = false
	/** by group, the devices that get our key again with the next message, though they can have it already */
	const forgottenDevices = new Map<string, Set<string>>()

	/** call before devices get our key, or before all are taken from the memory of a group that keeps its key */
	const startDelivery = (jid: string) => void deliveries.set(jid, (deliveries.get(jid) ?? 0) + 1)

	/** call once it is saved who got our key, or when nobody did. After a failed send that isn't known */
	const endDelivery = (jid: string) => {
		// a device that changed meanwhile was not known to have the key
		if (state.getChangeCount() > (state.checkedChanges.get(jid) ?? 0)) hasUncheckedGroups = true
		const left = (deliveries.get(jid) ?? 1) - 1
		if (left) deliveries.set(jid, left)
		else deliveries.delete(jid)
	}

	/** call when devices were taken from the memory of a group that keeps its key */
	const onDevicesForgotten = (groupJid: string, deviceJids: string[]) => {
		const forgotten = forgottenDevices.get(groupJid) ?? new Set()
		for (const jid of deviceJids) forgotten.add(jid)
		if (forgotten.size) forgottenDevices.set(groupJid, forgotten)
	}

	/** runs work that changes who has to lose our key, or get it again. It counts as unsaved until it is done */
	const track = async (work: () => Promise<void>) => {
		running++
		try {
			await work()
		} finally {
			running--
		}
	}

	const tracked =
		<T extends unknown[]>(handle: (...args: T) => Promise<void>) =>
		(...args: T) =>
			track(() => handle(...args))

	lidLayout.hasUnsavedGroupChanges = () =>
		running > 0 ||
		hasUncheckedGroups ||
		state.getLastDroppedChange() > 0 ||
		state.unsavedGroups.size > 0 ||
		deliveries.size > 0 ||
		forgottenDevices.size > 0 ||
		state.unmappedDepartures.size > 0

	return {
		startDelivery,
		endDelivery,
		onDevicesForgotten,
		track,
		tracked,
		markUnchecked: () => {
			hasUncheckedGroups = true
		},
		onRotated: (groupJid: string) => {
			deliveries.delete(groupJid)
			forgottenDevices.delete(groupJid)
		},
		onMemoryChanged: (groupJid: string, memory: SenderKeyMemory | null) => {
			const forgotten = forgottenDevices.get(groupJid)
			if (!forgotten) return
			if (memory) {
				for (const device of forgotten) if (memory[device]) forgotten.delete(device)
			}

			if (!forgotten.size) forgottenDevices.delete(groupJid)
		}
	}
}
