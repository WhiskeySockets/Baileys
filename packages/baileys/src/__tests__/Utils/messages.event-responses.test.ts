import Long from 'long'
import { proto } from 'protococktail'
import { sha256 } from '../../Utils/crypto'
import {
	getAggregateResponsesInEventMessage,
	updateMessageWithEventResponse,
	updateMessageWithPollUpdate
} from '../../Utils/messages'

const GROUP = '120363000000000000@g.us'
const ALICE = '100000000000001@lid'
const BOB = '100000000000002@lid'
const CAROL = '100000000000003@lid'
const { EventResponseType } = proto.Message.EventResponseMessage

const key = (participant: string, id: string) => ({ remoteJid: GROUP, participant, id })

/** the shape processMessage emits on messages.update */
type LiveEventResponse = proto.IEventResponse & {
	senderTimestampMs?: number | Long
	response?: proto.Message.IEventResponseMessage
}

describe('getAggregateResponsesInEventMessage', () => {
	it('groups live responses by their response type', () => {
		const eventResponses: LiveEventResponse[] = [
			{ eventResponseMessageKey: key(ALICE, 'R1'), response: { response: EventResponseType.GOING } },
			{ eventResponseMessageKey: key(BOB, 'R2'), response: { response: EventResponseType.NOT_GOING } },
			{ eventResponseMessageKey: key(CAROL, 'R3'), response: { response: EventResponseType.MAYBE } }
		]

		expect(getAggregateResponsesInEventMessage({ eventResponses })).toEqual([
			{ response: 'GOING', responders: [ALICE] },
			{ response: 'NOT_GOING', responders: [BOB] },
			{ response: 'MAYBE', responders: [CAROL] }
		])
	})

	it('groups history sync responses by their response type', () => {
		const eventResponses: proto.IEventResponse[] = [
			{ eventResponseMessageKey: key(ALICE, 'R1'), eventResponseMessage: { response: EventResponseType.MAYBE } },
			{ eventResponseMessageKey: key(BOB, 'R2'), eventResponseMessage: { response: EventResponseType.MAYBE } }
		]

		expect(getAggregateResponsesInEventMessage({ eventResponses })).toEqual([
			{ response: 'GOING', responders: [] },
			{ response: 'NOT_GOING', responders: [] },
			{ response: 'MAYBE', responders: [ALICE, BOB] }
		])
	})

	it('skips unknown or missing responses', () => {
		const eventResponses: LiveEventResponse[] = [
			{ eventResponseMessageKey: key(ALICE, 'R1'), response: { response: EventResponseType.UNKNOWN } },
			{ eventResponseMessageKey: key(BOB, 'R2') }
		]

		const aggregate = getAggregateResponsesInEventMessage({ eventResponses })
		expect(aggregate.flatMap(a => a.responders)).toEqual([])
	})

	it('names your own response as me', () => {
		const eventResponses: proto.IEventResponse[] = [
			{
				eventResponseMessageKey: { remoteJid: GROUP, fromMe: true, id: 'R1' },
				eventResponseMessage: { response: EventResponseType.GOING }
			}
		]

		const [going] = getAggregateResponsesInEventMessage({ eventResponses }, 'me@s.whatsapp.net')
		expect(going).toEqual({ response: 'GOING', responders: ['me@s.whatsapp.net'] })
	})
})

describe('updateMessageWithPollUpdate', () => {
	const hash = (option: string) => sha256(Buffer.from(option))

	it('ignores an older vote that arrives after a newer one from the same voter', () => {
		const msg: { pollUpdates?: proto.IPollUpdate[] } = {}
		const newer: proto.IPollUpdate = {
			pollUpdateMessageKey: key(ALICE, 'V2'),
			vote: { selectedOptions: [hash('Tea')] },
			senderTimestampMs: 2_000
		}
		const older: proto.IPollUpdate = {
			pollUpdateMessageKey: key(ALICE, 'V1'),
			vote: { selectedOptions: [hash('Coffee')] },
			senderTimestampMs: 1_000
		}

		updateMessageWithPollUpdate(msg, newer)
		updateMessageWithPollUpdate(msg, older)

		expect(msg.pollUpdates).toEqual([newer])
	})

	it('ignores an older empty unvote that arrives after a newer vote', () => {
		const msg: { pollUpdates?: proto.IPollUpdate[] } = {}
		const newer: proto.IPollUpdate = {
			pollUpdateMessageKey: key(ALICE, 'V2'),
			vote: { selectedOptions: [hash('Tea')] },
			senderTimestampMs: Long.fromNumber(2_000)
		}
		const olderUnvote: proto.IPollUpdate = {
			pollUpdateMessageKey: key(ALICE, 'V1'),
			vote: { selectedOptions: [] },
			senderTimestampMs: Long.fromNumber(1_000)
		}

		updateMessageWithPollUpdate(msg, newer)
		updateMessageWithPollUpdate(msg, olderUnvote)

		expect(msg.pollUpdates).toEqual([newer])
	})

	it('replaces an older vote with a newer or equal-timestamp vote, and removes on newer unvote', () => {
		const msg: { pollUpdates?: proto.IPollUpdate[] } = {}
		const first: proto.IPollUpdate = {
			pollUpdateMessageKey: key(ALICE, 'V1'),
			vote: { selectedOptions: [hash('Coffee')] },
			senderTimestampMs: 1_000
		}
		const second: proto.IPollUpdate = {
			pollUpdateMessageKey: key(ALICE, 'V2'),
			vote: { selectedOptions: [hash('Tea')] },
			senderTimestampMs: 2_000
		}
		const tie: proto.IPollUpdate = {
			pollUpdateMessageKey: key(ALICE, 'V3'),
			vote: { selectedOptions: [hash('Juice')] },
			senderTimestampMs: 2_000
		}
		const unvote: proto.IPollUpdate = {
			pollUpdateMessageKey: key(ALICE, 'V4'),
			vote: { selectedOptions: [] },
			senderTimestampMs: 3_000
		}

		updateMessageWithPollUpdate(msg, first)
		updateMessageWithPollUpdate(msg, second)
		expect(msg.pollUpdates).toEqual([second])

		updateMessageWithPollUpdate(msg, tie)
		expect(msg.pollUpdates).toEqual([tie])

		updateMessageWithPollUpdate(msg, unvote)
		expect(msg.pollUpdates).toEqual([])
	})

	it('keeps votes from different voters independent', () => {
		const msg: { pollUpdates?: proto.IPollUpdate[] } = {}
		const alice: proto.IPollUpdate = {
			pollUpdateMessageKey: key(ALICE, 'V1'),
			vote: { selectedOptions: [hash('Coffee')] },
			senderTimestampMs: 2_000
		}
		const bob: proto.IPollUpdate = {
			pollUpdateMessageKey: key(BOB, 'V2'),
			vote: { selectedOptions: [hash('Tea')] },
			senderTimestampMs: 1_000
		}

		updateMessageWithPollUpdate(msg, alice)
		updateMessageWithPollUpdate(msg, bob)

		expect(msg.pollUpdates).toEqual([alice, bob])
	})
})

describe('updateMessageWithEventResponse', () => {
	it('ignores an older live RSVP that arrives after a newer one', () => {
		const msg: { eventResponses?: proto.IEventResponse[] } = {}
		const newer: LiveEventResponse = {
			eventResponseMessageKey: key(ALICE, 'R2'),
			senderTimestampMs: 2_000,
			response: { response: EventResponseType.NOT_GOING, timestampMs: 2_000 }
		}
		const older: LiveEventResponse = {
			eventResponseMessageKey: key(ALICE, 'R1'),
			senderTimestampMs: 1_000,
			response: { response: EventResponseType.GOING, timestampMs: 1_000 }
		}

		updateMessageWithEventResponse(msg, newer)
		updateMessageWithEventResponse(msg, older)

		expect(msg.eventResponses).toEqual([newer])
	})

	it('orders history sync RSVPs by eventResponseMessage.timestampMs before server timestampMs', () => {
		const msg: { eventResponses?: proto.IEventResponse[] } = {}
		const newerBySender: proto.IEventResponse = {
			eventResponseMessageKey: key(ALICE, 'R2'),
			timestampMs: Long.fromNumber(5_000),
			eventResponseMessage: { response: EventResponseType.GOING, timestampMs: Long.fromNumber(2_000) }
		}
		const olderBySender: proto.IEventResponse = {
			eventResponseMessageKey: key(ALICE, 'R1'),
			timestampMs: Long.fromNumber(9_000),
			eventResponseMessage: { response: EventResponseType.MAYBE, timestampMs: Long.fromNumber(1_000) }
		}

		updateMessageWithEventResponse(msg, newerBySender)
		updateMessageWithEventResponse(msg, olderBySender)

		expect(msg.eventResponses).toEqual([newerBySender])
	})

	it('replaces an older RSVP with a newer or equal-timestamp RSVP and preserves other responders', () => {
		const msg: { eventResponses?: proto.IEventResponse[] } = {}
		const first: LiveEventResponse = {
			eventResponseMessageKey: key(ALICE, 'R1'),
			senderTimestampMs: 1_000,
			response: { response: EventResponseType.GOING, timestampMs: 1_000 }
		}
		const second: LiveEventResponse = {
			eventResponseMessageKey: key(ALICE, 'R2'),
			senderTimestampMs: 2_000,
			response: { response: EventResponseType.MAYBE, timestampMs: 2_000 }
		}
		const tie: LiveEventResponse = {
			eventResponseMessageKey: key(ALICE, 'R3'),
			senderTimestampMs: 2_000,
			response: { response: EventResponseType.NOT_GOING, timestampMs: 2_000 }
		}
		const bob: LiveEventResponse = {
			eventResponseMessageKey: key(BOB, 'R4'),
			senderTimestampMs: 500,
			response: { response: EventResponseType.GOING, timestampMs: 500 }
		}

		updateMessageWithEventResponse(msg, first)
		updateMessageWithEventResponse(msg, second)
		expect(msg.eventResponses).toEqual([second])

		updateMessageWithEventResponse(msg, tie)
		expect(msg.eventResponses).toEqual([tie])

		updateMessageWithEventResponse(msg, bob)
		expect(msg.eventResponses).toEqual([tie, bob])
	})
})
