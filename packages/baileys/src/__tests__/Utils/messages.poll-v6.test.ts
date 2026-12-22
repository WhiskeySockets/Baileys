import { proto } from 'protococktail'
import type { WAMessage } from '../../Types'
import { sha256 } from '../../Utils/crypto'
import { buildPollAddOptionLists, isGroupHistoryShareableMessage } from '../../Utils/group-history'
import {
	generateWAMessageContent,
	getAggregateVotesInPollMessage,
	getContentType,
	normalizeMessageContent,
	updateMessageWithPollAddOption
} from '../../Utils/messages'
import { isRealMessage } from '../../Utils/process-message'

const GROUP = '120363000000000000@g.us'
const noopUpload = async () => ({ mediaUrl: '', directPath: '' })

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

	it('emits pollCreationMessageV6 when allowAddOption or hideParticipantName is set', async () => {
		const withAllowAdd = await generateWAMessageContent(
			{ poll: { name: 'Lunch?', values: ['Pizza', 'Sushi'], selectableCount: 1, allowAddOption: true } },
			{ upload: noopUpload }
		)
		expect(withAllowAdd.pollCreationMessageV6).toMatchObject({
			name: 'Lunch?',
			selectableOptionsCount: 1,
			allowAddOption: true
		})
		expect(withAllowAdd.pollCreationMessageV6?.hideParticipantName).toBeFalsy()
		expect(withAllowAdd.pollCreationMessageV3).toBeFalsy()

		const withHideNames = await generateWAMessageContent(
			{ poll: { name: 'Lunch?', values: ['Pizza', 'Sushi'], hideParticipantName: true } },
			{ upload: noopUpload }
		)
		expect(withHideNames.pollCreationMessageV6).toMatchObject({
			name: 'Lunch?',
			hideParticipantName: true
		})
		expect(withHideNames.pollCreationMessageV6?.allowAddOption).toBeFalsy()

		const withBoth = await generateWAMessageContent(
			{ poll: { name: 'Lunch?', values: ['Pizza', 'Sushi'], allowAddOption: true, hideParticipantName: true } },
			{ upload: noopUpload }
		)
		expect(withBoth.pollCreationMessageV6).toMatchObject({
			allowAddOption: true,
			hideParticipantName: true
		})
	})

	it('keeps pollCreationMessageV2 for announcement groups even when allowAddOption or hideParticipantName is set', async () => {
		const cag = await generateWAMessageContent(
			{
				poll: {
					name: 'Lunch?',
					values: ['Pizza', 'Sushi'],
					toAnnouncementGroup: true,
					allowAddOption: true,
					hideParticipantName: true
				}
			},
			{ upload: noopUpload }
		)
		expect(cag.pollCreationMessageV2).toMatchObject({
			name: 'Lunch?',
			allowAddOption: true,
			hideParticipantName: true
		})
		expect(cag.pollCreationMessageV6).toBeFalsy()
	})

	it('keeps existing poll version when allowAddOption and hideParticipantName are false or omitted', async () => {
		const single = await generateWAMessageContent(
			{
				poll: {
					name: 'Lunch?',
					values: ['Pizza', 'Sushi'],
					selectableCount: 1,
					allowAddOption: false,
					hideParticipantName: false
				}
			},
			{ upload: noopUpload }
		)
		expect(single.pollCreationMessageV3).toBeTruthy()
		expect(single.pollCreationMessageV3?.allowAddOption).toBeFalsy()
		expect(single.pollCreationMessageV3?.hideParticipantName).toBeFalsy()
		expect(single.pollCreationMessageV6).toBeFalsy()

		const multi = await generateWAMessageContent(
			{ poll: { name: 'Lunch?', values: ['Pizza', 'Sushi'], selectableCount: 0 } },
			{ upload: noopUpload }
		)
		expect(multi.pollCreationMessage).toBeTruthy()
		expect(multi.pollCreationMessageV6).toBeFalsy()
	})

	it('resolves votes on added options via updateMessageWithPollAddOption and addedOptionNames', () => {
		const msg: WAMessage = {
			key: { remoteJid: GROUP, fromMe: true, id: 'POLL' },
			message: pollV6(),
			pollUpdates: [
				{
					pollUpdateMessageKey: { remoteJid: GROUP, id: 'VOTE_1', participant: '111@s.whatsapp.net' },
					vote: { selectedOptions: [sha256(Buffer.from('Tacos'))] }
				},
				{
					pollUpdateMessageKey: { remoteJid: GROUP, id: 'VOTE_2', participant: '222@s.whatsapp.net' },
					vote: { selectedOptions: [sha256(Buffer.from('Burgers'))] }
				}
			]
		}

		// Before applying added options, votes resolve as Unknown unless passed via addedOptionNames
		expect(getAggregateVotesInPollMessage(msg, undefined, ['Tacos', 'Burgers'])).toEqual([
			{ name: 'Pizza', voters: [] },
			{ name: 'Sushi', voters: [] },
			{ name: 'Tacos', voters: ['111@s.whatsapp.net'] },
			{ name: 'Burgers', voters: ['222@s.whatsapp.net'] }
		])

		// Merging added options onto the stored poll resolves votes without passing addedOptionNames
		updateMessageWithPollAddOption(msg, { addOption: { optionName: 'Tacos' } })
		updateMessageWithPollAddOption(msg, { addOption: { optionName: 'Tacos' } }) // duplicate ignored
		updateMessageWithPollAddOption(msg, { addOption: { optionName: 'Burgers', optionDatetime: 1700000000 } })
		expect(msg.message?.pollCreationMessageV6?.options).toHaveLength(4)
		expect(getAggregateVotesInPollMessage(msg)).toEqual([
			{ name: 'Pizza', voters: [] },
			{ name: 'Sushi', voters: [] },
			{ name: 'Tacos', voters: ['111@s.whatsapp.net'] },
			{ name: 'Burgers', voters: ['222@s.whatsapp.net'] }
		])
	})

	it('unwraps ephemeral and V4 wrapped polls when adding options and aggregating votes', () => {
		const wrapped: WAMessage = {
			key: { remoteJid: GROUP, fromMe: true, id: 'POLL_V4' },
			message: {
				ephemeralMessage: {
					message: {
						pollCreationMessageV4: {
							message: { pollCreationMessageV6: { name: 'Lunch?', options: [{ optionName: 'Pizza' }] } }
						}
					}
				}
			},
			pollUpdates: [
				{
					pollUpdateMessageKey: { remoteJid: GROUP, id: 'VOTE_1', participant: '111@s.whatsapp.net' },
					vote: { selectedOptions: [sha256(Buffer.from('Tacos'))] }
				}
			]
		}

		updateMessageWithPollAddOption(wrapped, { addOption: { optionName: 'Tacos' } })
		expect(getAggregateVotesInPollMessage(wrapped)).toEqual([
			{ name: 'Pizza', voters: [] },
			{ name: 'Tacos', voters: ['111@s.whatsapp.net'] }
		])
	})
})
