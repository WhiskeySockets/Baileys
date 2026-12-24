import { proto } from 'protococktail'
import { PROCESSABLE_HISTORY_TYPES } from '../../Defaults'
import { sha256 } from '../../Utils/crypto'
import { processHistoryMessage } from '../../Utils/history'
import {
	getAggregateResponsesInEventMessage,
	getAggregateVotesInPollMessage,
	updateMessageWithEventResponse,
	updateMessageWithPollUpdate
} from '../../Utils/messages'

describe('processHistoryMessage', () => {
	it.each(PROCESSABLE_HISTORY_TYPES)('keeps only the last valid country code per LID for sync type %i', syncType => {
		const accounts = [
			{ lid: '111@lid', countryCode: 'MY' },
			{ lid: '222', countryCode: '60', isUsernameDeleted: true },
			{ lid: '111@lid', countryCode: 'es', username: 'example', pnLearnState: proto.Account.PnLearnState.HIDDEN },
			{ lid: '111@lid', countryCode: ' ' }
		]
		const bytes = proto.HistorySync.encode({ syncType, accounts }).finish()
		const result = processHistoryMessage(proto.HistorySync.decode(bytes))

		expect(result).toHaveProperty('lidCountryCodes', [
			{ lid: '222', countryCode: '60' },
			{ lid: '111@lid', countryCode: 'es' }
		])
		expect(result.contacts).toEqual([])
		expect(result.lidPnMappings).toEqual([])
	})

	it('omits country codes when no account supplies both fields', () => {
		const accounts = [{ lid: '111@lid' }, { countryCode: 'MY' }, { lid: ' ', countryCode: 'MY' }]
		expect(processHistoryMessage({ accounts })).not.toHaveProperty('lidCountryCodes')
		expect(processHistoryMessage({})).not.toHaveProperty('lidCountryCodes')
	})

	describe('phoneNumberToLidMappings extraction', () => {
		it('should extract LID-PN mappings from history sync payload', () => {
			const historySync: proto.IHistorySync = {
				syncType: proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP,
				conversations: [],
				phoneNumberToLidMappings: [
					{ lidJid: '11111111111111@lid', pnJid: '1234567890123@s.whatsapp.net' },
					{ lidJid: '22222222222222@lid', pnJid: '9876543210987@s.whatsapp.net' }
				]
			}

			const result = processHistoryMessage(historySync)

			expect(result.lidPnMappings).toEqual([
				{ lid: '11111111111111@lid', pn: '1234567890123@s.whatsapp.net' },
				{ lid: '22222222222222@lid', pn: '9876543210987@s.whatsapp.net' }
			])
		})

		it('should skip mappings with missing lidJid or pnJid', () => {
			const historySync: proto.IHistorySync = {
				syncType: proto.HistorySync.HistorySyncType.RECENT,
				conversations: [],
				phoneNumberToLidMappings: [
					{ lidJid: undefined, pnJid: '1234567890123@s.whatsapp.net' },
					{ lidJid: '11111111111111@lid', pnJid: undefined },
					{ lidJid: '22222222222222@lid', pnJid: '9876543210987@s.whatsapp.net' }
				]
			}

			const result = processHistoryMessage(historySync)

			expect(result.lidPnMappings).toEqual([{ lid: '22222222222222@lid', pn: '9876543210987@s.whatsapp.net' }])
		})

		it('should return empty array when no mappings exist', () => {
			const historySync: proto.IHistorySync = {
				syncType: proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP,
				conversations: []
			}

			const result = processHistoryMessage(historySync)

			expect(result.lidPnMappings).toEqual([])
		})

		it('should process mappings regardless of sync type', () => {
			const syncTypes = [proto.HistorySync.HistorySyncType.PUSH_NAME, proto.HistorySync.HistorySyncType.ON_DEMAND]

			for (const syncType of syncTypes) {
				const historySync: proto.IHistorySync = {
					syncType,
					conversations: [],
					pushnames: [],
					phoneNumberToLidMappings: [{ lidJid: '11111111111111@lid', pnJid: '1234567890123@s.whatsapp.net' }]
				}

				const result = processHistoryMessage(historySync)

				expect(result.lidPnMappings).toEqual([{ lid: '11111111111111@lid', pn: '1234567890123@s.whatsapp.net' }])
			}
		})
	})

	describe('conversations processing', () => {
		it('reads the chats and messages of a recent conversations answer', () => {
			const id = '11111111111111@lid'
			const pnJid = '1234567890123@s.whatsapp.net'
			const { RECENT_CONVERSATIONS_ON_DEMAND: syncType } = proto.HistorySync.HistorySyncType

			const result = processHistoryMessage({
				syncType,
				conversations: [{ id, pnJid, messages: [{ message: { key: { remoteJid: id, id: 'M1', fromMe: false } } }] }]
			})

			expect(PROCESSABLE_HISTORY_TYPES).toContain(syncType)
			expect(result.chats.map(chat => chat.id)).toEqual([id])
			expect(result.messages.map(message => message.key.id)).toEqual(['M1'])
			expect(result.lidPnMappings).toEqual([{ lid: id, pn: pnJid }])
			expect(processHistoryMessage({ syncType }).chats).toEqual([])
		})

		it('should extract contacts with LID and PN from conversations', () => {
			const historySync: proto.IHistorySync = {
				syncType: proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP,
				conversations: [
					{
						id: '1234567890123@s.whatsapp.net',
						name: 'Test User',
						lidJid: '11111111111111@lid',
						pnJid: '1234567890123@s.whatsapp.net'
					}
				]
			}

			const result = processHistoryMessage(historySync)

			expect(result.contacts).toHaveLength(1)
			expect(result.contacts[0]).toEqual({
				id: '1234567890123@s.whatsapp.net',
				name: 'Test User',
				lid: '11111111111111@lid',
				phoneNumber: '1234567890123@s.whatsapp.net'
			})
		})
	})

	describe('LID-PN mapping extraction from conversations', () => {
		it('should extract mapping when chat.id is LID and pnJid exists', () => {
			const historySync: proto.IHistorySync = {
				syncType: proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP,
				conversations: [
					{
						id: '11111111111111@lid',
						pnJid: '1234567890123@s.whatsapp.net'
					}
				]
			}

			const result = processHistoryMessage(historySync)

			expect(result.lidPnMappings).toContainEqual({
				lid: '11111111111111@lid',
				pn: '1234567890123@s.whatsapp.net'
			})
		})

		it('should extract mapping when chat.id is PN and lidJid exists', () => {
			const historySync: proto.IHistorySync = {
				syncType: proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP,
				conversations: [
					{
						id: '1234567890123@s.whatsapp.net',
						lidJid: '11111111111111@lid'
					}
				]
			}

			const result = processHistoryMessage(historySync)

			expect(result.lidPnMappings).toContainEqual({
				lid: '11111111111111@lid',
				pn: '1234567890123@s.whatsapp.net'
			})
		})

		it('should not extract mapping for group chats', () => {
			const historySync: proto.IHistorySync = {
				syncType: proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP,
				conversations: [
					{
						id: '123456789012345678@g.us',
						lidJid: '11111111111111@lid',
						pnJid: '1234567890123@s.whatsapp.net'
					}
				]
			}

			const result = processHistoryMessage(historySync)

			expect(result.lidPnMappings).toEqual([])
		})

		it('should combine mappings from phoneNumberToLidMappings and conversations', () => {
			const historySync: proto.IHistorySync = {
				syncType: proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP,
				phoneNumberToLidMappings: [{ lidJid: '11111111111111@lid', pnJid: '1111111111111@s.whatsapp.net' }],
				conversations: [
					{
						id: '22222222222222@lid',
						pnJid: '2222222222222@s.whatsapp.net'
					}
				]
			}

			const result = processHistoryMessage(historySync)

			expect(result.lidPnMappings).toHaveLength(2)
			expect(result.lidPnMappings).toContainEqual({
				lid: '11111111111111@lid',
				pn: '1111111111111@s.whatsapp.net'
			})
			expect(result.lidPnMappings).toContainEqual({
				lid: '22222222222222@lid',
				pn: '2222222222222@s.whatsapp.net'
			})
		})

		it('should extract mapping for hosted LID users', () => {
			const historySync: proto.IHistorySync = {
				syncType: proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP,
				conversations: [
					{
						id: '11111111111111@hosted.lid',
						pnJid: '1234567890123@hosted'
					}
				]
			}

			const result = processHistoryMessage(historySync)

			expect(result.lidPnMappings).toContainEqual({
				lid: '11111111111111@hosted.lid',
				pn: '1234567890123@hosted'
			})
		})

		it('should extract mapping for hosted PN users', () => {
			const historySync: proto.IHistorySync = {
				syncType: proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP,
				conversations: [
					{
						id: '1234567890123@hosted',
						lidJid: '11111111111111@hosted.lid'
					}
				]
			}

			const result = processHistoryMessage(historySync)

			expect(result.lidPnMappings).toContainEqual({
				lid: '11111111111111@hosted.lid',
				pn: '1234567890123@hosted'
			})
		})

		it('should extract mapping from userReceipt when pnJid is missing and chat.id is LID', () => {
			// Based on real-world case: LID chat without pnJid but userReceipt contains PN
			// See: https://github.com/WhiskeySockets/Baileys/pull/2282#issuecomment-3777941679
			const historySync: proto.IHistorySync = {
				syncType: proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP,
				conversations: [
					{
						id: '211071956705386@lid',
						// pnJid is intentionally missing
						messages: [
							{
								message: {
									key: {
										remoteJid: '211071956705386@lid',
										fromMe: true,
										id: '3EB052FF8D9D00646C9994'
									},
									messageTimestamp: 1768320044,
									userReceipt: [
										{
											userJid: '5518999991234@s.whatsapp.net',
											receiptTimestamp: 1768320045,
											readTimestamp: 1768327083
										}
									]
								}
							}
						]
					}
				]
			}

			const result = processHistoryMessage(historySync)

			expect(result.lidPnMappings).toContainEqual({
				lid: '211071956705386@lid',
				pn: '5518999991234@s.whatsapp.net'
			})
		})

		it('should not extract mapping from userReceipt when pnJid already exists', () => {
			const historySync: proto.IHistorySync = {
				syncType: proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP,
				conversations: [
					{
						id: '211071956705386@lid',
						pnJid: '5518888881234@s.whatsapp.net', // pnJid exists
						messages: [
							{
								message: {
									key: {
										remoteJid: '211071956705386@lid',
										fromMe: true,
										id: '3EB052FF8D9D00646C9994'
									},
									userReceipt: [
										{
											userJid: '5518999991234@s.whatsapp.net' // different PN
										}
									]
								}
							}
						]
					}
				]
			}

			const result = processHistoryMessage(historySync)

			// Should use pnJid, not userReceipt
			expect(result.lidPnMappings).toContainEqual({
				lid: '211071956705386@lid',
				pn: '5518888881234@s.whatsapp.net'
			})
			// Should NOT contain the userReceipt PN
			expect(result.lidPnMappings).not.toContainEqual({
				lid: '211071956705386@lid',
				pn: '5518999991234@s.whatsapp.net'
			})
		})

		it('should not extract mapping from userReceipt when fromMe is false', () => {
			const historySync: proto.IHistorySync = {
				syncType: proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP,
				conversations: [
					{
						id: '211071956705386@lid',
						messages: [
							{
								message: {
									key: {
										remoteJid: '211071956705386@lid',
										fromMe: false, // Not from me
										id: '3EB052FF8D9D00646C9994'
									},
									userReceipt: [
										{
											userJid: '5518999991234@s.whatsapp.net'
										}
									]
								}
							}
						]
					}
				]
			}

			const result = processHistoryMessage(historySync)

			// Should not extract mapping when fromMe is false
			expect(result.lidPnMappings).not.toContainEqual({
				lid: '211071956705386@lid',
				pn: '5518999991234@s.whatsapp.net'
			})
		})

		it('should not extract mapping from userReceipt when userJid is also a LID', () => {
			const historySync: proto.IHistorySync = {
				syncType: proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP,
				conversations: [
					{
						id: '211071956705386@lid',
						messages: [
							{
								message: {
									key: {
										remoteJid: '211071956705386@lid',
										fromMe: true,
										id: '3EB052FF8D9D00646C9994'
									},
									userReceipt: [
										{
											userJid: '152230971891797@lid' // Also a LID, not a PN
										}
									]
								}
							}
						]
					}
				]
			}

			const result = processHistoryMessage(historySync)

			// Should not create a LID->LID mapping
			expect(result.lidPnMappings).toHaveLength(0)
		})
	})

	describe('pastParticipants extraction', () => {
		it('should pass through pastParticipants from history sync payload', () => {
			const pastParticipants = [
				{
					groupJid: '123456789012345678@g.us',
					pastParticipants: [
						{ userJid: '1234567890123@s.whatsapp.net', leaveReason: 1, leaveTs: 1700000000 },
						{ userJid: '9876543210987@s.whatsapp.net', leaveReason: 2, leaveTs: 1700000001 }
					]
				}
			]

			const historySync: proto.IHistorySync = {
				syncType: proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP,
				conversations: [],
				pastParticipants
			}

			const result = processHistoryMessage(historySync)

			expect(result.pastParticipants).toEqual(pastParticipants)
		})

		it('should return undefined pastParticipants when not present in payload', () => {
			const historySync: proto.IHistorySync = {
				syncType: proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP,
				conversations: []
			}

			const result = processHistoryMessage(historySync)

			expect(result.pastParticipants).toBeUndefined()
		})

		it('should pass through empty pastParticipants array', () => {
			const historySync: proto.IHistorySync = {
				syncType: proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP,
				conversations: [],
				pastParticipants: []
			}

			const result = processHistoryMessage(historySync)

			expect(result.pastParticipants).toEqual([])
		})

		it('should pass through pastParticipants with multiple groups', () => {
			const pastParticipants = [
				{
					groupJid: '111111111111111111@g.us',
					pastParticipants: [{ userJid: '1111111111111@s.whatsapp.net', leaveReason: 1, leaveTs: 1700000000 }]
				},
				{
					groupJid: '222222222222222222@g.us',
					pastParticipants: [{ userJid: '2222222222222@s.whatsapp.net', leaveReason: 2, leaveTs: 1700000001 }]
				}
			]

			const historySync: proto.IHistorySync = {
				syncType: proto.HistorySync.HistorySyncType.RECENT,
				conversations: [],
				pastParticipants
			}

			const result = processHistoryMessage(historySync)

			expect(result.pastParticipants).toEqual(pastParticipants)
		})
	})

	describe('messageAddOns extraction for pollUpdates and eventResponses', () => {
		const GROUP = '120363000000000001@g.us'
		const ALICE = '100000000000001@lid'

		it('populates pollUpdates from WebMessageInfo.messageAddOns when pollUpdates is empty', () => {
			const pizzaHash = sha256(Buffer.from('Pizza'))
			const historySync: proto.IHistorySync = {
				syncType: proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP,
				conversations: [
					{
						id: GROUP,
						messages: [
							{
								message: {
									key: { remoteJid: GROUP, fromMe: true, id: 'POLL-1' },
									message: {
										pollCreationMessageV3: {
											name: 'Dinner',
											options: [{ optionName: 'Pizza' }, { optionName: 'Pasta' }]
										}
									},
									pollUpdates: [],
									messageAddOns: [
										{
											messageAddOnType: proto.MessageAddOn.MessageAddOnType.POLL_UPDATE,
											messageAddOnKey: { remoteJid: GROUP, participant: ALICE, fromMe: false, id: 'VOTE-1' },
											senderTimestampMs: 1_700_000_000_000,
											serverTimestampMs: 1_700_000_001_000,
											status: proto.WebMessageInfo.Status.DELIVERY_ACK,
											legacyMessage: { pollVote: { selectedOptions: [pizzaHash] } }
										},
										// malformed addon missing key should be ignored
										{
											messageAddOnType: proto.MessageAddOn.MessageAddOnType.POLL_UPDATE,
											legacyMessage: { pollVote: { selectedOptions: [pizzaHash] } }
										}
									]
								}
							}
						]
					}
				]
			}

			const result = processHistoryMessage(historySync)
			const [pollMsg] = result.messages

			expect(pollMsg?.pollUpdates).toHaveLength(1)
			expect(pollMsg?.pollUpdates?.[0]).toMatchObject({
				pollUpdateMessageKey: { remoteJid: GROUP, participant: ALICE, fromMe: false, id: 'VOTE-1' },
				senderTimestampMs: 1_700_000_000_000,
				serverTimestampMs: 1_700_000_001_000,
				unread: true
			})
			expect(getAggregateVotesInPollMessage(pollMsg!)).toEqual([
				{ name: 'Pizza', voters: [ALICE] },
				{ name: 'Pasta', voters: [] }
			])
		})

		it('populates eventResponses from WebMessageInfo.messageAddOns when eventResponses is empty', () => {
			const historySync: proto.IHistorySync = {
				syncType: proto.HistorySync.HistorySyncType.RECENT,
				conversations: [
					{
						id: GROUP,
						messages: [
							{
								message: {
									key: { remoteJid: GROUP, fromMe: true, id: 'EVT-1' },
									message: { eventMessage: { name: 'Launch' } },
									eventResponses: [],
									messageAddOns: [
										{
											messageAddOnType: proto.MessageAddOn.MessageAddOnType.EVENT_RESPONSE,
											messageAddOnKey: { remoteJid: GROUP, participant: ALICE, fromMe: false, id: 'RSVP-1' },
											serverTimestampMs: 1_700_000_002_000,
											status: proto.WebMessageInfo.Status.READ,
											legacyMessage: {
												eventResponseMessage: {
													response: proto.Message.EventResponseMessage.EventResponseType.GOING,
													timestampMs: 1_700_000_000_500
												}
											}
										}
									]
								}
							}
						]
					}
				]
			}

			const result = processHistoryMessage(historySync)
			const [eventMsg] = result.messages

			expect(eventMsg?.eventResponses).toEqual([
				{
					eventResponseMessageKey: { remoteJid: GROUP, participant: ALICE, fromMe: false, id: 'RSVP-1' },
					timestampMs: 1_700_000_002_000,
					eventResponseMessage: {
						response: proto.Message.EventResponseMessage.EventResponseType.GOING,
						timestampMs: 1_700_000_000_500
					},
					unread: false
				}
			])
			expect(getAggregateResponsesInEventMessage(eventMsg!)).toEqual([
				{ response: 'GOING', responders: [ALICE] },
				{ response: 'NOT_GOING', responders: [] },
				{ response: 'MAYBE', responders: [] }
			])
		})

		it('preserves existing pollUpdates when already populated', () => {
			const existingVote: proto.IPollUpdate = {
				pollUpdateMessageKey: { remoteJid: GROUP, participant: ALICE, fromMe: false, id: 'EXISTING' },
				vote: { selectedOptions: [sha256(Buffer.from('A'))] },
				senderTimestampMs: 1_000
			}
			const historySync: proto.IHistorySync = {
				syncType: proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP,
				conversations: [
					{
						id: GROUP,
						messages: [
							{
								message: {
									key: { remoteJid: GROUP, fromMe: true, id: 'POLL-2' },
									pollUpdates: [existingVote],
									messageAddOns: [
										{
											messageAddOnType: proto.MessageAddOn.MessageAddOnType.POLL_UPDATE,
											messageAddOnKey: { remoteJid: GROUP, participant: ALICE, fromMe: false, id: 'ADDON' },
											legacyMessage: { pollVote: { selectedOptions: [sha256(Buffer.from('B'))] } }
										}
									]
								}
							}
						]
					}
				]
			}

			const result = processHistoryMessage(historySync)
			expect(result.messages[0]?.pollUpdates).toEqual([existingVote])
		})

		const historyWith = (message: proto.IWebMessageInfo): proto.IHistorySync => ({
			syncType: proto.HistorySync.HistorySyncType.RECENT,
			conversations: [{ id: GROUP, messages: [{ message }] }]
		})

		it('keeps only the latest vote of each person', () => {
			const BOB = '100000000000002@lid'
			const vote = (participant: string, id: string, senderTimestampMs: number, options: string[]) => ({
				messageAddOnType: proto.MessageAddOn.MessageAddOnType.POLL_UPDATE,
				messageAddOnKey: { remoteJid: GROUP, participant, fromMe: false, id },
				senderTimestampMs,
				legacyMessage: { pollVote: { selectedOptions: options.map(o => sha256(Buffer.from(o))) } }
			})

			const [poll] = processHistoryMessage(
				historyWith({
					key: { remoteJid: GROUP, fromMe: true, id: 'POLL-3' },
					message: {
						pollCreationMessageV3: { name: 'Dinner', options: [{ optionName: 'Pizza' }, { optionName: 'Pasta' }] }
					},
					messageAddOns: [
						vote(ALICE, 'A2', 2_000, ['Pasta']),
						vote(ALICE, 'A1', 1_000, ['Pizza']),
						// the withdrawal is newer than the vote listed after it
						vote(BOB, 'B2', 2_000, []),
						vote(BOB, 'B1', 1_000, ['Pizza'])
					]
				})
			).messages

			expect(getAggregateVotesInPollMessage(poll!)).toEqual([
				{ name: 'Pizza', voters: [] },
				{ name: 'Pasta', voters: [ALICE] }
			])

			// Bob's older vote arrives after the history that had his withdrawal
			updateMessageWithPollUpdate(poll!, {
				pollUpdateMessageKey: { remoteJid: GROUP, participant: BOB, fromMe: false, id: 'B1' },
				vote: { selectedOptions: [sha256(Buffer.from('Pizza'))] },
				senderTimestampMs: 1_000
			})
			expect(getAggregateVotesInPollMessage(poll!)[0]).toEqual({ name: 'Pizza', voters: [] })
		})

		it('keeps only the latest response of each person, with the sender time', () => {
			const { GOING, NOT_GOING } = proto.Message.EventResponseMessage.EventResponseType
			const rsvp = (id: string, senderTimestampMs: number, response: number) => ({
				messageAddOnType: proto.MessageAddOn.MessageAddOnType.EVENT_RESPONSE,
				messageAddOnKey: { remoteJid: GROUP, participant: ALICE, fromMe: false, id },
				senderTimestampMs,
				serverTimestampMs: 9_000,
				legacyMessage: { eventResponseMessage: { response } }
			})

			const [event] = processHistoryMessage(
				historyWith({
					key: { remoteJid: GROUP, fromMe: true, id: 'EVT-2' },
					message: { eventMessage: { name: 'Launch' } },
					messageAddOns: [rsvp('R2', 2_000, NOT_GOING), rsvp('R1', 1_000, GOING)]
				})
			).messages

			expect(event!.eventResponses).toHaveLength(1)
			// both times survive when the message is stored or shared as protobuf
			const stored = proto.WebMessageInfo.decode(proto.WebMessageInfo.encode(event!).finish()).eventResponses[0]!
			expect(Number(stored.timestampMs)).toBe(9_000)
			expect(Number(stored.eventResponseMessage?.timestampMs)).toBe(2_000)

			// made after the stored response, before the server recorded that one
			updateMessageWithEventResponse(event!, {
				eventResponseMessageKey: { remoteJid: GROUP, participant: ALICE, fromMe: false, id: 'R3' },
				eventResponseMessage: { response: GOING, timestampMs: 3_000 }
			})
			expect(getAggregateResponsesInEventMessage(event!)[0]).toEqual({ response: 'GOING', responders: [ALICE] })
		})
	})
})
