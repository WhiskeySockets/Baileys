import { proto } from 'protococktail'
import type { ChatMutation } from '../../Types'
import { parseQuickReplies } from '../../Utils/quick-replies'

const mutation = (
	index: string[],
	action: object,
	operation = proto.SyncdMutation.SyncdOperation.SET
): ChatMutation => ({
	index,
	operation,
	syncAction: { value: { quickReplyAction: action } }
})

describe('parseQuickReplies', () => {
	it('returns quick replies and skips other mutations', () => {
		const replies = parseQuickReplies([
			mutation(['quick_reply', '1'], { shortcut: 'hours', message: 'Open 8-18', keywords: ['time'], count: 2 }),
			mutation(['mute', '123@s.whatsapp.net'], { shortcut: 'x', message: 'y' })
		])
		expect(replies).toEqual([
			{
				shortcut: 'hours',
				message: 'Open 8-18',
				timestamp: '1',
				keywords: ['time'],
				count: 2,
				associatedLabelIds: [],
				deleted: false
			}
		])
	})

	it('hides deleted replies unless asked', () => {
		const mutations = [
			mutation(['quick_reply', '1'], { shortcut: 'a', message: 'b', deleted: true }),
			mutation(['quick_reply', '2'], { shortcut: 'c', message: 'd' }, proto.SyncdMutation.SyncdOperation.REMOVE)
		]
		expect(parseQuickReplies(mutations)).toEqual([])
		expect(parseQuickReplies(mutations, true).map(r => r.timestamp)).toEqual(['1', '2'])
	})
})
