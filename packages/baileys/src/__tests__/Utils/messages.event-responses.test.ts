import { proto } from 'protococktail'
import { getAggregateResponsesInEventMessage } from '../../Utils/messages'

const GROUP = '120363000000000000@g.us'
const ALICE = '100000000000001@lid'
const BOB = '100000000000002@lid'
const CAROL = '100000000000003@lid'
const { EventResponseType } = proto.Message.EventResponseMessage

const key = (participant: string, id: string) => ({ remoteJid: GROUP, participant, id })

/** the shape processMessage emits on messages.update */
type LiveEventResponse = proto.IEventResponse & { response?: proto.Message.IEventResponseMessage }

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
