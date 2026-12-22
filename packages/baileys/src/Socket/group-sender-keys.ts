import { parseAddress, senderKeyId } from 'libsignal'
import type { SignalKeyStoreWithTransaction } from '../Types'
import type { SignalRepositoryWithLIDStore } from '../Types/Signal'
import type { ILogger } from '../Utils/logger'
import { isHostedLidUser, isJidGroup, isLidUser, isPnUser, jidDecode, jidNormalizedUser } from '../WABinary'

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
	 * devices that lost our key while the store could not list its groups (`undefined` is every device).
	 * They are checked when a group is read for the first time
	 */
	const missedChanges = new Map<string, Set<number | undefined>>()
	const checkedForMissedChanges = new Set<string>()
	/** groups whose key must be replaced before the next message, because the store failed to save a change */
	const unsavedGroups = new Set<string>()
	const communityAnnounceGroups = new Set<string>()

	const setGroup = (groupJid: string, memory: SenderKeyMemory | null | undefined) => {
		for (const user of usersByGroup.get(groupJid) ?? []) {
			const groups = groupsByUser.get(user)
			groups?.delete(groupJid)
			if (!groups?.size) groupsByUser.delete(user)
		}

		usersByGroup.delete(groupJid)
		const users = new Set<string>()
		for (const [deviceJid, hasKey] of Object.entries(memory ?? {})) {
			const user = hasKey && jidNormalizedUser(deviceJid)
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
				const alternate =
					isLidUser(user) || isHostedLidUser(user)
						? await lidMapping.getPNForLID(user)
						: isPnUser(user)
							? await lidMapping.getLIDForPN(user, { useUSync: false })
							: null
				if (alternate) users.add(jidNormalizedUser(alternate))
			} catch (err) {
				logger.warn({ err, jid: user }, 'failed to map a group member')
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

	/** the next message gives these users our current key again */
	const forgetUsers = (groupJid: string, users: Set<string>) =>
		runForGroup(groupJid, async () => {
			const kept = await keys.transaction(async () => {
				const memory = await readMemory(groupJid)
				if (!holdsKey(memory, users)) return
				const next = Object.fromEntries(Object.entries(memory!).filter(([jid]) => !users.has(jidNormalizedUser(jid))))
				await keys.set({ 'sender-key-memory': { [groupJid]: next } })
				return next
			}, `sender-key-memory:${groupJid}`)
			if (kept) onMemoryChanged(groupJid, kept)
		})

	const holdsKey = (memory: SenderKeyMemory | undefined, users: Set<string>, device?: number) =>
		Object.entries(memory ?? {}).some(
			([jid, hasKey]) =>
				hasKey &&
				users.has(jidNormalizedUser(jid)) &&
				(device === undefined || (jidDecode(jid)?.device ?? 0) === device)
		)

	/** The devices that have our key, read to send a message to the group */
	const getMemoryForSend = async (groupJid: string): Promise<SenderKeyMemory> => {
		if (unsavedGroups.has(groupJid)) {
			await rotateNow(groupJid, () => true, { unsaved: true })
		} else if (missedChanges.size && !checkedForMissedChanges.has(groupJid)) {
			await rotateNow(
				groupJid,
				memory =>
					[...missedChanges].some(([user, devices]) =>
						[...devices].some(device => holdsKey(memory, new Set([user]), device))
					),
				{ missed: true }
			)
		}

		// from here on the group is in the index, so later changes find it
		checkedForMissedChanges.add(groupJid)
		const memory = await readMemory(groupJid)
		onMemoryRead(groupJid, memory)
		return { ...memory }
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
		if (keys.list || keys.listIds) {
			await ensureLoaded()
		} else {
			for (const user of users) {
				missedChanges.set(user, (missedChanges.get(user) ?? new Set()).add(device))
			}
		}

		const groups = new Set([...users].flatMap(user => [...(groupsByUser.get(user) ?? [])]))
		for (const groupJid of groups) {
			try {
				await rotateIf(groupJid, memory => holdsKey(memory, users, device), { jids, device })
			} catch (err) {
				logger.warn({ err, groupJid }, 'failed to replace our group sender key')
			}
		}
	}

	/**
	 * Replaces the key of one group if any of these participants has it (WAWebDBGroupParticipantHelpers.removeParticipantInfo).
	 * Community announcement groups are too large for that, so there only the participants are forgotten (removeParticipantInfoCAG).
	 */
	const rotateForParticipants = async (groupJid: string, jids: string[]) => {
		const users = await resolveUsers(jids)
		// our own devices may not be listed. If we left, start with a new key when we are back
		const isMe = getOwnJids().some(jid => users.has(jidNormalizedUser(jid)))
		if (communityAnnounceGroups.has(groupJid) && !isMe) {
			await forgetUsers(groupJid, users)
			return
		}

		await rotateIf(groupJid, memory => isMe || holdsKey(memory, users), { jids })
	}

	/** Always replaces the key of one group, e.g. after a member changed their number */
	const rotateGroup = (groupJid: string) => rotateIf(groupJid, () => true, {})

	return {
		resolveUsers,
		getMemoryForSend,
		replaceBeforeNextSend,
		setCommunityAnnounce,
		rotateForUser,
		rotateForParticipants,
		rotateGroup,
		onMemoryChanged
	}
}
