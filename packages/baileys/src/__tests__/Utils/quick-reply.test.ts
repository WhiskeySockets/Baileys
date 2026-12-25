import { proto } from 'protococktail'
import { chatModificationToAppPatch } from '../../Utils/chat-utils'

describe('quickReply app state mutation', () => {
	it('preserves count and keywords when adding or editing a quick reply (WAWebQuickRepliesSync)', () => {
		const patch = chatModificationToAppPatch(
			{
				quickReply: {
					timestamp: '1700000000',
					shortcut: 'hours',
					message: 'Open 8-18',
					keywords: ['open', 'schedule'],
					associatedLabelIds: ['7'],
					count: 4
				}
			},
			''
		)

		expect(patch).toMatchObject({
			syncAction: {
				quickReplyAction: {
					count: 4,
					deleted: false,
					keywords: ['open', 'schedule'],
					associatedLabelIds: ['7'],
					message: 'Open 8-18',
					shortcut: 'hours'
				}
			},
			index: ['quick_reply', '1700000000'],
			type: 'regular',
			apiVersion: 2,
			operation: proto.SyncdMutation.SyncdOperation.SET
		})
	})

	it('encodes deletion with empty fields and deleted: true (WAWebQuickRepliesSync)', () => {
		const patch = chatModificationToAppPatch(
			{
				quickReply: {
					timestamp: '1700000000',
					deleted: true
				}
			},
			''
		)

		expect(patch).toMatchObject({
			syncAction: {
				quickReplyAction: {
					count: 0,
					deleted: true,
					keywords: [],
					message: '',
					shortcut: ''
				}
			},
			index: ['quick_reply', '1700000000'],
			type: 'regular',
			apiVersion: 2,
			operation: proto.SyncdMutation.SyncdOperation.SET
		})
	})
})
