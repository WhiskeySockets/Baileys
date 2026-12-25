import { peekOtherUser } from '../Signal/lid-mapping'
import type { SignalRepositoryWithLIDStore, WAMessageKey } from '../Types'
import { isHostedLidUser, isHostedPnUser, isLidUser, isPnUser, jidDecode, jidNormalizedUser } from '../WABinary'

/** how many reported messages can still be corrected by a late answer */
const MAX_REPORTED = 200

type LostSend = { key: WAMessageKey; isLost: boolean }

const addTo = (sends: Map<string, LostSend[]>, send: LostSend) => {
	const sameId = sends.get(send.key.id!)
	if (sameId) sameId.push(send)
	else sends.set(send.key.id!, [send])
}

const removeFrom = (sends: Map<string, LostSend[]>, send: LostSend) => {
	const sameId = sends.get(send.key.id!)
	const index = sameId?.indexOf(send) ?? -1
	if (index < 0) return false
	if (sameId!.length === 1) sends.delete(send.key.id!)
	else sameId!.splice(index, 1)
	return true
}

/**
 * Finds messages that were written to a connection that was already lost. Such a write reports no error, so only
 * this shows that the message very probably did not arrive.
 */
export const makeLostSends = () => {
	/** by message ID: messages that are being sent, and lost ones until the connection ends */
	const open = new Map<string, LostSend[]>()
	/** by message ID, oldest first */
	const reported = new Map<string, LostSend[]>()
	let reportedCount = 0

	return {
		/** Call before the write, and `done` in any case once the send is over. */
		track(key: WAMessageKey) {
			const send: LostSend = { key: { ...key }, isLost: false }
			addTo(open, send)
			return {
				/** The message was written to a connection that was already lost, and no answer shows that it arrived. */
				lost: () => {
					send.isLost = true
				},
				/** @param hasFailed - the caller got an error, so there is nothing to report */
				done: (hasFailed = false) => {
					if (hasFailed || !send.isLost) removeFrom(open, send)
				}
			}
		},
		/** The connection ended: returns the messages to report. */
		takeLost() {
			const lost: LostSend[] = []
			for (const sends of open.values()) {
				for (const send of sends) if (send.isLost) lost.push(send)
			}

			open.clear()

			const firstKept = Math.max(0, lost.length - MAX_REPORTED)
			for (const [id, sends] of reported) {
				if (reportedCount + lost.length - firstKept <= MAX_REPORTED) break
				reported.delete(id)
				reportedCount -= sends.length
			}

			for (let i = firstKept; i < lost.length; i++) {
				addTo(reported, lost[i]!)
				reportedCount++
			}

			return lost
		},
		/**
		 * The server or a recipient answered.
		 *
		 * @param chat - the chat the answer names
		 * @param isSameChat - whether two JIDs name the same chat; only asked if a message with this ID is known
		 * @returns the key of the message if it was reported as lost before
		 */
		confirm(chat: string, id: string, isSameChat: (a: string, b: string) => boolean): WAMessageKey | undefined {
			const isAnswered = ({ key }: LostSend) => isSameChat(key.remoteJid!, chat)
			const sending = open.get(id)?.find(isAnswered)
			if (sending) removeFrom(open, sending)
			const send = reported.get(id)?.find(isAnswered)
			if (!send) return
			removeFrom(reported, send)
			reportedCount--
			return send.key
		},
		clear() {
			open.clear()
			reported.clear()
			reportedCount = 0
		},
		get openCount() {
			return open.size
		}
	}
}

export type LostSends = ReturnType<typeof makeLostSends>

/** Splits a person's JID, whichever of their devices or hosted domains it names. */
const parsePerson = (jid: string) => {
	const kind = isLidUser(jid) || isHostedLidUser(jid) ? 'lid' : isPnUser(jid) || isHostedPnUser(jid) ? 'pn' : undefined
	const user = kind && jidDecode(jid)?.user
	return user ? { kind, user } : undefined
}

/**
 * Whether two JIDs name the same chat, also when one is a phone number and the other a LID. Only memory is read:
 * sending to someone looks up their other address anyway.
 */
export const isSameChat = (
	a: string,
	b: string,
	me: { id: string; lid?: string } | undefined,
	lidMapping: SignalRepositoryWithLIDStore['lidMapping']
) => {
	const first = parsePerson(jidNormalizedUser(a))
	const second = parsePerson(jidNormalizedUser(b))
	if (!first || !second) return jidNormalizedUser(a) === jidNormalizedUser(b)
	if (first.kind === second.kind) return first.user === second.user
	const [pn, lid] = first.kind === 'pn' ? [first.user, second.user] : [second.user, first.user]
	if (me?.lid && jidDecode(me.id)?.user === pn && jidDecode(me.lid)?.user === lid) return true
	return peekOtherUser(lidMapping, 'pn', pn) === lid || peekOtherUser(lidMapping, 'lid', lid) === pn
}
