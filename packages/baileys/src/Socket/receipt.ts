import { proto } from '../../WAProto/index.js'
import type { MessageUserReceiptUpdate } from '../Types'
import { getStatusFromReceiptType } from '../Utils/generics'
import { type BinaryNode, getBinaryNodeChildren, jidDecode, jidNormalizedUser } from '../WABinary'
import { isLidJid, isPnJid } from './groups'

export function receiptTimestampField(status: proto.WebMessageInfo.Status | undefined) {
	switch (status) {
		case proto.WebMessageInfo.Status.DELIVERY_ACK:
			return 'receiptTimestamp'
		case proto.WebMessageInfo.Status.READ:
			return 'readTimestamp'
		case proto.WebMessageInfo.Status.PLAYED:
			return 'playedTimestamp'
	}
}

/** The envelope id acknowledges the batch. Only the participants node identifies the message. */
export function aggregateReceipts(remoteJid: string, participants: BinaryNode, outerType?: string) {
	const byMessage = participants.attrs.message_id !== undefined
	const id = participants.attrs.message_id ?? participants.attrs.key
	const updates: MessageUserReceiptUpdate[] = []
	const usernames: { id: string; username: string; timestamp: number }[] = []
	if (id) {
		for (const { attrs } of getBinaryNodeChildren(participants, 'user')) {
			const { jid, participant_username: username } = attrs
			const timestamp = Number(attrs.t)
			const field = receiptTimestampField(getStatusFromReceiptType(byMessage ? attrs.type : outerType))
			if (!field || !Number.isSafeInteger(timestamp) || timestamp <= 0 || !jid || (!isLidJid(jid) && !isPnJid(jid)))
				continue
			const device = jidDecode(jid)
			if (!device?.user || (device.device !== undefined && (!Number.isSafeInteger(device.device) || device.device < 0)))
				continue
			const userJid = jidNormalizedUser(jid)
			if (username) usernames.push({ id: userJid, username, timestamp })
			updates.push({
				key: { remoteJid, fromMe: true, id },
				receipt: { userJid, [field]: timestamp }
			})
		}
	}

	return { updates, usernames }
}
