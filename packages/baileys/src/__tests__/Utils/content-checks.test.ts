import { jest } from '@jest/globals'
import type { AnyMessageContent, EventMessageOptions, PollMessageOptions } from '../../Types'
import { validateEvent, validatePoll } from '../../Utils/content-checks'
import type { ILogger } from '../../Utils/logger'
import { generateWAMessageContent } from '../../Utils/messages'

const options = (count: number) => Array.from({ length: count }, (_, index) => `option ${index}`)
const poll = (overrides: Partial<PollMessageOptions> = {}): PollMessageOptions => ({
	name: 'Lunch?',
	values: options(3),
	...overrides
})
const startDate = new Date('2027-01-10T15:00:00Z')
const event = (overrides: Partial<EventMessageOptions> = {}): EventMessageOptions => ({
	name: 'Team sync',
	startDate,
	...overrides
})

describe('validatePoll', () => {
	it.each([
		poll(),
		poll({ values: options(2), selectableCount: 2 }),
		poll({ values: options(12), name: 'x'.repeat(255) }),
		poll({ values: ['a'.repeat(100), 'b'] }),
		poll({ correctAnswer: 'option 1', selectableCount: 1 }),
		poll({ contentType: 'IMAGE', optionImageHashes: [1, 2, 3].map(byte => new Uint8Array(32).fill(byte)) })
	])('finds nothing in a poll within the limits', valid => {
		expect(validatePoll(valid)).toEqual([])
	})

	it.each<[string, Partial<PollMessageOptions>]>([
		['name', { name: '' }],
		['name', { name: 'x'.repeat(256) }],
		['values', { values: options(1) }],
		['values', { values: options(13) }],
		['values', { values: ['A', 'A'] }],
		['values[1]', { values: ['A', ''] }],
		['values[0]', { values: ['x'.repeat(101), 'B'] }],
		['optionImageHashes', { contentType: 'IMAGE', optionImageHashes: options(3).map(() => new Uint8Array(32)) }],
		['optionImageHashes', { contentType: 'IMAGE' }],
		['optionImageHashes', { contentType: 'IMAGE', optionImageHashes: [new Uint8Array(32)] }],
		['optionImageHashes', { contentType: 'IMAGE', optionImageHashes: [1, 2, 3].map(byte => new Uint8Array(byte)) }],
		['contentType', { optionImageHashes: [1, 2, 3].map(byte => new Uint8Array(32).fill(byte)) }],
		['optionImageHashes', { contentType: 'IMAGE', optionImageHashes: [] }],
		['correctAnswer', { correctAnswer: 'something else' }],
		['correctAnswer', { correctAnswer: '' }],
		['selectableCount', { correctAnswer: 'option 1', selectableCount: 2 }],
		['allowAddOption', { correctAnswer: 'option 1', allowAddOption: true }],
		['selectableCount', { selectableCount: 4 }],
		['selectableCount', { selectableCount: 1.5 }],
		['messageSecret', { messageSecret: new Uint8Array(16) }]
	])('names %s when it is wrong', (field, wrong) => {
		expect(validatePoll(poll(wrong)).map(problem => problem.field)).toEqual([field])
	})

	it('names an empty list of image hashes, which sendMessage refuses', async () => {
		const wrong = poll({ optionImageHashes: [] })
		expect(validatePoll(wrong).map(problem => problem.field)).toEqual(['contentType', 'optionImageHashes'])
		await expect(generateWAMessageContent({ poll: wrong }, {} as never)).rejects.toMatchObject({
			output: { statusCode: 400 }
		})
		expect(validatePoll(poll({ optionImageHashes: undefined }))).toEqual([])
	})
})

describe('validateEvent', () => {
	it('finds nothing in an event within the limits', () => {
		expect(
			validateEvent(
				event({
					name: 'x'.repeat(100),
					description: 'x'.repeat(2048),
					endDate: startDate,
					location: { name: 'Office', degreesLatitude: 0, degreesLongitude: 0 }
				})
			)
		).toEqual([])
		expect(validateEvent(event({ location: { name: 'Office' } }))).toEqual([])
		expect(validateEvent(event({ reminderOffsetSec: 0 }))).toEqual([])
	})

	it.each<[string, Partial<EventMessageOptions>]>([
		['name', { name: '' }],
		['name', { name: 'x'.repeat(101) }],
		['description', { description: 'x'.repeat(2049) }],
		['location.name', { location: { name: 'x'.repeat(2049) } }],
		['location', { location: { degreesLatitude: 1 } }],
		['startDate', { startDate: new Date(NaN) }],
		['endDate', { endDate: new Date(startDate.getTime() - 1000) }],
		['reminderOffsetSec', { reminderOffsetSec: -1 }],
		['reminderOffsetSec', { reminderOffsetSec: 1.5 }],
		['messageSecret', { messageSecret: new Uint8Array(16) }]
	])('names %s when it is wrong', (field, wrong) => {
		expect(validateEvent(event(wrong)).map(problem => problem.field)).toEqual([field])
	})
})

describe('sending', () => {
	const build = async (content: AnyMessageContent, getCallLink?: () => Promise<string | undefined>) => {
		const warn = jest.fn()
		const logger = { warn } as unknown as ILogger
		return { warn, content: await generateWAMessageContent(content, { logger, getCallLink } as never) }
	}

	it('still sends a poll outside of the limits, and warns without its content', async () => {
		const { warn, content } = await build({ poll: poll({ name: '', values: ['secret plan'] }) })
		expect(content.pollCreationMessage?.options).toHaveLength(1)
		expect(warn).toHaveBeenCalledTimes(1)
		expect(JSON.stringify(warn.mock.calls)).not.toContain('secret plan')
	})

	it('still sends an event outside of the limits, and warns', async () => {
		const { warn, content } = await build({ event: event({ endDate: new Date(startDate.getTime() - 1000) }) })
		expect(content.eventMessage?.name).toBe('Team sync')
		expect(warn).toHaveBeenCalledTimes(1)
	})

	it('does not warn about valid content', async () => {
		expect((await build({ poll: poll() })).warn).not.toHaveBeenCalled()
		expect((await build({ event: event() })).warn).not.toHaveBeenCalled()
	})

	it('leaves the call link out when WhatsApp gives none', async () => {
		const { warn, content } = await build({ event: event({ call: 'video' }) }, async () => undefined)
		expect(content.eventMessage?.joinLink).toBeFalsy()
		expect(warn).toHaveBeenCalledTimes(1)
		const linked = await build({ event: event({ call: 'video' }) }, async () => 'TOKEN')
		expect(linked.content.eventMessage?.joinLink).toMatch(/TOKEN$/)
	})
})
