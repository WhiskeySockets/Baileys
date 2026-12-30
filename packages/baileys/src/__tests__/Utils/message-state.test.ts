import { proto } from 'protococktail'
import type { WAMessage } from '../../Types'
import { getKeepUpdate, getPinUpdate, WEB_PIN_DURATION } from '../../Utils/message-state'

const me = { id: '10:1@s.whatsapp.net', lid: '11:1@lid' }
const group = '42@g.us'
const author = '22:3@lid'
const key = { remoteJid: group, participant: author, fromMe: false, id: 'change' }
const target = { remoteJid: group, fromMe: true, id: 'original' }
const undo: WAMessage = {
	key,
	message: { keepInChatMessage: { key: target, keepType: proto.KeepType.UNDO_KEEP_FOR_ALL, timestampMs: 2000 } }
}

describe('getKeepUpdate', () => {
	it('translates an incoming author undo without rewriting the stored key', () => {
		const update = getKeepUpdate(undo, me)
		expect(update).toEqual({
			key: { ...target, participant: '22@lid', fromMe: false },
			actor: '22@lid',
			action: 'undo',
			senderTimestampMs: 2000,
			authorVeto: true,
			id: 'change'
		})
		expect(target.fromMe).toBe(true)
	})

	it('honours a sender veto, including tied timestamps and alternate identities', () => {
		const previous = getKeepUpdate(undo, me)
		const keep = {
			key: { ...key, participant: '33@lid', id: 'next' },
			message: {
				keepInChatMessage: {
					key: { ...target, fromMe: false, participant: '22@lid' },
					keepType: proto.KeepType.KEEP_FOR_ALL,
					timestampMs: 2000
				}
			}
		}
		expect(getKeepUpdate(keep, me, previous)).toBeUndefined()
		const restored = getKeepUpdate(
			{ ...keep, key: { ...keep.key, participant: '44@s.whatsapp.net', participantAlt: '22@lid' } },
			me,
			previous
		)
		expect(restored).toMatchObject({ action: 'keep', authorVeto: false })
		expect(getKeepUpdate(undo, me, restored)).toBeUndefined()
	})

	it('resolves my direct message from the peer perspective and rejects unrelated or malformed changes', () => {
		const key = { remoteJid: author, fromMe: false, id: 'undo' }
		const keep = {
			key: { ...target, remoteJid: me.id, fromMe: false },
			keepType: proto.KeepType.UNDO_KEEP_FOR_ALL,
			timestampMs: 3000
		}
		expect(getKeepUpdate({ key, message: { keepInChatMessage: keep } }, me)).toMatchObject({
			key: { remoteJid: '22@lid', id: 'original', fromMe: true },
			authorVeto: false
		})
		expect(getKeepUpdate({ ...undo, key }, me)).toBeUndefined()
		expect(getKeepUpdate({ key, message: { keepInChatMessage: { ...keep, timestampMs: -1 } } }, me)).toBeUndefined()
		expect(getKeepUpdate({ key, message: { conversation: 'hello' } }, me)).toBeUndefined()
	})
})

describe('getPinUpdate', () => {
	const pin = (time: number, duration: number, type = proto.Message.PinInChatMessage.Type.PIN_FOR_ALL): WAMessage => ({
		key,
		messageTimestamp: 100,
		message: {
			pinInChatMessage: { type, key: target, senderTimestampMs: time },
			messageContextInfo: { messageAddOnDurationInSecs: duration }
		}
	})

	it('uses server time for expiry and keeps the original author and sender time', () => {
		const update = getPinUpdate(pin(2000, WEB_PIN_DURATION), me)
		expect(update).toEqual({
			action: 'pin',
			key: { ...target, participant: '22@lid', fromMe: false },
			actor: '22@lid',
			id: 'change',
			senderTimestampMs: 2000,
			duration: 604800,
			expiresAt: 604900
		})
		expect(getPinUpdate(pin(1000, 86400), me, update)).toBeUndefined()
		const removal = getPinUpdate(pin(3000, 0, proto.Message.PinInChatMessage.Type.UNPIN_FOR_ALL), me, update)
		expect(removal?.action).toBe('unpin')
		expect(removal?.expiresAt).toBeUndefined()
		expect(getPinUpdate(pin(2000, 86400), me, removal)).toBeUndefined()
	})

	it('uses sender time without a server timestamp and rejects missing, negative and indefinite pins', () => {
		expect(getPinUpdate({ ...pin(2500, 86400), messageTimestamp: undefined }, me)?.expiresAt).toBe(86402)
		expect(getPinUpdate(pin(2000, 0), me)).toBeUndefined()
		expect(getPinUpdate(pin(2000, -5), me)).toBeUndefined()
		expect(getPinUpdate(pin(0, 86400), me)).toBeUndefined()
	})

	it('keeps the Baileys one-day default and accepts the seven-day Web duration', async () => {
		const { generateWAMessageContent } = await import('../../Utils/messages')
		for (const time of [undefined, WEB_PIN_DURATION] as const) {
			const content = await generateWAMessageContent({ pin: target, type: 1, time }, {} as never)
			const decoded = proto.Message.decode(proto.Message.encode(content).finish())
			expect(decoded.messageContextInfo?.messageAddOnDurationInSecs).toBe(time ?? 86400)
		}
	})
})
