import { proto } from 'protococktail'
import type { PollMessageOptions } from '../../Types'
import { generateWAMessageContent, getAggregateVotesInPollMessage, getPollCreationMessage } from '../../Utils/messages'

const generate = (poll: Partial<PollMessageOptions>) =>
	generateWAMessageContent(
		{ poll: { name: 'Capital of France?', values: ['Lyon', 'Paris'], ...poll } },
		{ upload: async () => ({ mediaUrl: '', directPath: '' }) }
	)

describe('quiz messages', () => {
	it('sends a single-choice poll with its correct answer', async () => {
		const message = await generate({ correctAnswer: 'Paris' })
		const decoded = proto.Message.decode(proto.Message.encode(message).finish())
		expect(decoded.pollCreationMessageV3).toMatchObject({
			pollType: proto.Message.PollType.QUIZ,
			correctAnswer: { optionName: 'Paris' },
			selectableOptionsCount: 1
		})
	})

	it('repeats the option hash in the answer of an image quiz', async () => {
		const poll = getPollCreationMessage(
			await generate({
				correctAnswer: 'Paris',
				contentType: 'IMAGE',
				optionImageHashes: [new Uint8Array(32), new Uint8Array(32).fill(1)]
			})
		)
		expect(poll?.correctAnswer?.optionHash).toMatch(/^[0-9a-f]{64}$/)
		expect(poll?.correctAnswer).toEqual(poll?.options?.[1])
	})

	it('counts the votes of an image poll', async () => {
		const message = await generate({
			contentType: 'IMAGE',
			optionImageHashes: [new Uint8Array(32), new Uint8Array(32).fill(1)]
		})
		const paris = Buffer.from(getPollCreationMessage(message)!.options![1]!.optionHash!, 'hex')
		const pollUpdates = [
			{
				pollUpdateMessageKey: { remoteJid: '22222@s.whatsapp.net', fromMe: false, id: 'V1' },
				vote: { selectedOptions: [paris] }
			}
		]
		const stored = JSON.parse(JSON.stringify(proto.Message.fromObject(message)))
		for (const poll of [message, stored]) {
			expect(getAggregateVotesInPollMessage({ message: poll, pollUpdates })).toEqual([
				{ name: 'Lyon', voters: [] },
				{ name: 'Paris', voters: ['22222@s.whatsapp.net'] }
			])
		}
	})

	it('leaves the quiz fields out of a normal poll', async () => {
		const poll = getPollCreationMessage(await generate({}))
		expect(poll).not.toHaveProperty('pollType')
		expect(poll).not.toHaveProperty('correctAnswer')
		expect(poll?.selectableOptionsCount).toBe(0)
	})

	it.each<[string, Partial<PollMessageOptions>]>([
		['an answer that is not an option', { correctAnswer: 'Nice' }],
		['an empty answer', { correctAnswer: '' }],
		['more than one choice', { correctAnswer: 'Paris', selectableCount: 2 }],
		['added options', { correctAnswer: 'Paris', allowAddOption: true }]
	])('rejects %s', async (_, poll) => {
		await expect(generate(poll)).rejects.toMatchObject({ output: { statusCode: 400 } })
	})
})
