import type { GroupHistoryRecord, SignalKeyStore } from '../Types'
import { areJidsSameUser, jidNormalizedUser } from '../WABinary'
import { withAdditionalKeyTypes } from './additional-key-types'
import { unixTimestampSeconds } from './generics'
import { makeKeyedMutex } from './make-mutex'

export type GroupHistoryReceiverState = NonNullable<GroupHistoryRecord['receivers']>[string]['state']

/**
 * Group message history state in the auth key store (`group-history` key type, one record
 * per group). Survives restarts, so a member is not sent the history twice and this account
 * imports one bundle per membership, like WA Web's `group-history-participant` table.
 */
export const makeGroupHistoryStore = (keyStore: SignalKeyStore) => {
	const keys = withAdditionalKeyTypes(keyStore)
	const locks = makeKeyedMutex()

	const read = async (groupJid: string): Promise<GroupHistoryRecord> => {
		const id = jidNormalizedUser(groupJid)
		const { [id]: record } = await keys.get('group-history', [id])
		return record || {}
	}

	const update = (groupJid: string, change: (record: GroupHistoryRecord) => GroupHistoryRecord | undefined) => {
		const id = jidNormalizedUser(groupJid)
		return locks.mutex(id, async () => {
			const next = change(await read(id))
			if (!next) {
				return
			}

			const empty = !next.imported && !Object.keys(next.receivers || {}).length
			await keys.set({ 'group-history': { [id]: empty ? null : next } })
		})
	}

	const findReceiver = (record: GroupHistoryRecord, jid: string) =>
		Object.entries(record.receivers || {}).find(([participant]) => areJidsSameUser(participant, jid))

	return {
		get: read,
		/** the state of a member, if someone already sent them the history */
		getReceiverState: async (groupJid: string, jid: string): Promise<GroupHistoryReceiverState | undefined> =>
			findReceiver(await read(groupJid), jid)?.[1].state,
		/**
		 * record members as having received the history; `history_sent` is never downgraded to
		 * `notice_sent` (WAWebGroupHistoryNoticeHandler only fills members without a state)
		 */
		markReceivers: (groupJid: string, jids: string[], state: GroupHistoryReceiverState) =>
			update(groupJid, record => {
				const receivers = { ...record.receivers }
				const t = unixTimestampSeconds()
				let changed = false
				for (const jid of jids) {
					const existing = findReceiver({ receivers }, jid)
					if (existing?.[1].state === 'history_sent' && state === 'notice_sent') {
						continue
					}

					const participant = existing?.[0] || jidNormalizedUser(jid)
					receivers[participant] = { state, t }
					changed = true
				}

				return changed ? { ...record, receivers } : undefined
			}),
		/** forget members who left, so they can get the history again when they rejoin */
		removeReceivers: (groupJid: string, jids: string[]) =>
			update(groupJid, record => {
				const receivers = { ...record.receivers }
				let changed = false
				for (const jid of jids) {
					const existing = findReceiver({ receivers }, jid)
					if (existing) {
						delete receivers[existing[0]]
						changed = true
					}
				}

				return changed ? { ...record, receivers } : undefined
			}),
		markImported: (groupJid: string, imported: NonNullable<GroupHistoryRecord['imported']>) =>
			update(groupJid, record => ({ ...record, imported })),
		/** a new membership starts: the next bundle may be imported again */
		clearImported: (groupJid: string) =>
			update(groupJid, record => (record.imported ? { ...record, imported: undefined } : undefined))
	}
}

export type GroupHistoryStore = ReturnType<typeof makeGroupHistoryStore>
