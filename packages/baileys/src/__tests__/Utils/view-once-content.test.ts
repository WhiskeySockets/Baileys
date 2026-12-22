import { proto } from 'protococktail'
import { isGroupHistoryShareableMessage } from '../../Utils/group-history'
import { getUnschedulableReason } from '../../Utils/scheduled-messages'

const image: proto.IMessage = { imageMessage: { mimetype: 'image/jpeg' } }

describe('view once media inside other wrappers', () => {
	it.each<[string, proto.IMessage]>([
		['a spoiler', { spoilerMessage: { message: { viewOnceMessage: { message: image } } } }],
		['a group mention', { groupMentionedMessage: { message: { viewOnceMessageV2: { message: image } } } }],
		[
			'a disappearing spoiler',
			{ ephemeralMessage: { message: { spoilerMessage: { message: { viewOnceMessage: { message: image } } } } } }
		],
		['a message sent from another device', { deviceSentMessage: { message: { viewOnceMessage: { message: image } } } }],
		['a spoiler, marked on the image', { spoilerMessage: { message: { imageMessage: { viewOnce: true } } } }]
	])('is not shared as group history or scheduled: %s', (_, message) => {
		expect(isGroupHistoryShareableMessage({ message })).toBe(false)
		expect(getUnschedulableReason(message)).toMatch('view once')
	})

	it('still shares a spoiler that is not view once', () => {
		expect(isGroupHistoryShareableMessage({ message: { spoilerMessage: { message: image } } })).toBe(true)
	})
})
