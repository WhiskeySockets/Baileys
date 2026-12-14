import { proto } from 'protococktail'
import type { WAMessage } from '../../Types'
import { sha256 } from '../../Utils/crypto'
import { buildPollAddOptionLists, isGroupHistoryShareableMessage } from '../../Utils/group-history'
import { getAggregateVotesInPollMessage, getContentType, normalizeMessageContent } from '../../Utils/messages'
import { isRealMessage } from '../../Utils/process-message'

const GROUP = '120363000000000000@g.us'

const poll: proto.Message.IPollCreationMessage = {
	name: 'Lunch?',
	options: [{ optionName: 'Pizza' }, { optionName: 'Sushi' }],
	selectableOptionsCount: 1,
	endTime: 1_800_000_000,
	hideParticipantName: true
}

/** a poll with an end time or hidden voter names, as WhatsApp sends it */
const pollV6 = (): proto.IMessage =>
	proto.Message.decode(proto.Message.encode({ pollCreationMessageV6: poll }).finish())

describe('pollCreationMessageV6', () => {
	it('decodes as a real poll message', () => {
		const message = pollV6()
		expect(getContentType(normalizeMessageContent(message))).toBe('pollCreationMessageV6')
		expect(message.pollCreationMessageV6?.endTime?.toString()).toBe('1800000000')
		expect(isRealMessage({ key: { remoteJid: GROUP, id: 'POLL' }, message })).toBe(true)
	})

	it('aggregates votes against its options', () => {
		const pizza = sha256(Buffer.from('Pizza'))
		const votes = getAggregateVotesInPollMessage({
			message: pollV6(),
			pollUpdates: [
				{
					pollUpdateMessageKey: { remoteJid: GROUP, id: 'VOTE', participant: '111@s.whatsapp.net' },
					vote: { selectedOptions: [pizza] }
				}
			]
		})
		expect(votes).toEqual([
			{ name: 'Pizza', voters: ['111@s.whatsapp.net'] },
			{ name: 'Sushi', voters: [] }
		])
	})

	it('is shared with group history like other poll versions', () => {
		expect(isGroupHistoryShareableMessage({ message: pollV6() })).toBe(true)
	})

	it('gets its add-option list built for group history', () => {
		const shared: WAMessage = {
			key: { remoteJid: GROUP, fromMe: true, id: 'POLL' },
			messageTimestamp: 1,
			message: pollV6()
		}
		const option: WAMessage = {
			key: { remoteJid: GROUP, fromMe: false, id: 'OPT', participant: '777@lid' },
			messageTimestamp: 2,
			message: {
				messageContextInfo: {
					messageAssociation: {
						associationType: proto.MessageAssociation.AssociationType.POLL_ADD_OPTION,
						parentMessageKey: { remoteJid: GROUP, fromMe: true, id: 'POLL' }
					}
				}
			},
			pollAddOption: { addOption: { optionName: 'Tacos' } }
		}
		expect(buildPollAddOptionLists([shared], [option], 3)).toHaveLength(1)
	})
})
