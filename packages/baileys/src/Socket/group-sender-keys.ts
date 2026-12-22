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

	/** call after every change of a group's `sender-key-memory` */
	const onMemoryChanged = (groupJid: string, memory: SenderKeyMemory | null) => {
		if (!isJidGroup(groupJid)) return
		changedGroups.add(groupJid)
		setGroup(groupJid, memory)
	}

	/** call after reading a group's `sender-key-memory`: stores that can't list their records are learned this way */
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

	const rotateIf = (
		groupJid: string,
		shouldRotate: (memory: SenderKeyMemory | undefined) => boolean,
		reason: Record<string, unknown>
	) =>
		runForGroup(groupJid, () =>
			keys.transaction(async () => {
				const { [groupJid]: memory } = await keys.get('sender-key-memory', [groupJid])
				if (!shouldRotate(memory)) return

				logger.debug({ groupJid, ...reason }, 'replacing our group sender key')
				const ownKeys: { [id: string]: null } = {}
				for (const jid of getOwnJids()) {
					ownKeys[senderKeyId(groupJid, parseAddress(signalRepository.jidToSignalProtocolAddress(jid)))] = null
				}

				await keys.set({ 'sender-key-memory': { [groupJid]: null }, 'sender-key': ownKeys })
				onMemoryChanged(groupJid, null)
			}, `sender-key-memory:${groupJid}`)
		)

	/** the next message gives these devices our current key again */
	const forgetDevices = (groupJid: string, isDevice: (jid: string) => boolean) =>
		runForGroup(groupJid, () =>
			keys.transaction(async () => {
				const { [groupJid]: memory } = await keys.get('sender-key-memory', [groupJid])
				if (!memory) return
				const kept = Object.fromEntries(Object.entries(memory).filter(([jid]) => !isDevice(jid)))
				if (Object.keys(kept).length === Object.keys(memory).length) return
				await keys.set({ 'sender-key-memory': { [groupJid]: kept } })
				onMemoryChanged(groupJid, kept)
			}, `sender-key-memory:${groupJid}`)
		)

	const holdsKey = (memory: SenderKeyMemory | undefined, users: Set<string>, device?: number) =>
		Object.entries(memory ?? {}).some(
			([jid, hasKey]) =>
				hasKey &&
				users.has(jidNormalizedUser(jid)) &&
				(device === undefined || (jidDecode(jid)?.device ?? 0) === device)
		)

	/**
	 * Replaces the key in every group where the user has it on `device`, or on any device if it's omitted
	 * (WAWebAdvUpdateParticipantApi.updateGroupParticipantsInTransaction).
	 */
	const rotateForUser = async (jids: string[], device?: number) => {
		const users = await resolveUsers(jids)
		await ensureLoaded()
		const groups = new Set([...users].flatMap(user => [...(groupsByUser.get(user) ?? [])]))
		for (const groupJid of groups) {
			await rotateIf(groupJid, memory => holdsKey(memory, users, device), { jids, device })
		}
	}

	/**
	 * Replaces the key of one group if any of these participants has it (WAWebDBGroupParticipantHelpers.removeParticipantInfo).
	 * Community announcement groups are too large for that, so there only the participants are forgotten (removeParticipantInfoCAG).
	 */
	const rotateForParticipants = async (groupJid: string, jids: string[], isCommunityAnnounce = false) => {
		const users = await resolveUsers(jids)
		// our own devices may not be listed. If we left, start with a new key when we are back
		const isMe = getOwnJids().some(jid => users.has(jidNormalizedUser(jid)))
		if (isCommunityAnnounce && !isMe) {
			await forgetDevices(groupJid, jid => users.has(jidNormalizedUser(jid)))
			return
		}

		await rotateIf(groupJid, memory => isMe || holdsKey(memory, users), { jids })
	}

	/** Always replaces the key of one group, e.g. after a member changed their number */
	const rotateGroup = (groupJid: string) => rotateIf(groupJid, () => true, {})

	return { resolveUsers, rotateForUser, rotateForParticipants, rotateGroup, onMemoryChanged, onMemoryRead }
}
