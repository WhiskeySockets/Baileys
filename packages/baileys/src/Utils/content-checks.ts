import type { ContentProblem, EventMessageOptions, PollMessageOptions } from '../Types'

/** What WhatsApp Web accepts in a poll it receives, and what its own form allows (WAWebPollsParsePollCreationMessageProto) */
const POLL = { nameLength: 255, optionLength: 100, minOptions: 2, maxOptions: 12 }
/** The limits of WhatsApp Web's parser of events (WAWebEventsParseEventCreationMessageProto) */
const EVENT = { nameLength: 100, textLength: 2048 }

const checkText = (field: string, text: unknown, maxLength: number, isRequired = true): ContentProblem[] => {
	if (text === undefined || text === null || text === '') {
		return isRequired ? [{ field, problem: 'is empty' }] : []
	}

	if (typeof text !== 'string') return [{ field, problem: 'is not a text' }]
	return text.length > maxLength ? [{ field, problem: `is longer than ${maxLength} characters` }] : []
}

/**
 * Checks a poll against the limits of the WhatsApp apps, before you send it.
 * An app may not show a poll that breaks them. `sendMessage` still sends it, and writes the problems to the logger.
 * It throws if the image hashes or the quiz are invalid, or if `selectableCount` is out of range.
 * This function names those problems too.
 *
 * @param poll - what you would pass as `poll` to `sendMessage()`
 * @returns the problems, or an empty list if there are none
 */
export const validatePoll = (poll: PollMessageOptions): ContentProblem[] => {
	const problems = checkText('name', poll.name, POLL.nameLength)
	const values = Array.isArray(poll.values) ? poll.values : []
	if (values.length < POLL.minOptions || values.length > POLL.maxOptions) {
		problems.push({ field: 'values', problem: `needs ${POLL.minOptions} to ${POLL.maxOptions} options` })
	}

	values.forEach((value, index) => problems.push(...checkText(`values[${index}]`, value, POLL.optionLength)))
	if (new Set(values).size < values.length) {
		problems.push({ field: 'values', problem: 'has the same option twice' })
	}

	const imageHashes = poll.optionImageHashes ?? []
	if (poll.contentType === 'IMAGE' || poll.optionImageHashes) {
		if (poll.contentType !== 'IMAGE') {
			problems.push({ field: 'contentType', problem: 'needs to be IMAGE for optionImageHashes' })
		}

		if (imageHashes.length !== values.length || values.some((_, index) => imageHashes[index]?.length !== 32)) {
			problems.push({ field: 'optionImageHashes', problem: 'needs one 32 byte SHA-256 digest for each option' })
		}
	}

	const hashes = imageHashes.map(hash => Buffer.from(hash ?? []).toString('base64'))
	if (new Set(hashes).size < hashes.length) {
		problems.push({ field: 'optionImageHashes', problem: 'has the same image twice' })
	}

	const count = poll.selectableCount ?? 0
	if (!Number.isInteger(count) || count < 0 || count > values.length) {
		problems.push({ field: 'selectableCount', problem: 'is not a whole number from 0 to the number of options' })
	}

	if (typeof poll.correctAnswer === 'string') {
		if (!values.includes(poll.correctAnswer)) {
			problems.push({ field: 'correctAnswer', problem: 'is not one of the options' })
		}

		if (count > 1) {
			problems.push({ field: 'selectableCount', problem: 'needs to be 1 in a quiz' })
		}

		if (poll.allowAddOption) {
			problems.push({ field: 'allowAddOption', problem: 'does not work in a quiz' })
		}
	}

	if (poll.messageSecret && poll.messageSecret.length !== 32) {
		problems.push({ field: 'messageSecret', problem: 'is not 32 bytes long' })
	}

	return problems
}

const isValidDate = (date: unknown): date is Date => date instanceof Date && !Number.isNaN(date.getTime())

/**
 * Checks an event against the limits of the WhatsApp apps, before you send it.
 * An app may not show an event that breaks them. `sendMessage` still sends it, and writes the problems to the logger.
 * It throws if `reminderOffsetSec` is invalid. This function names that problem too.
 *
 * @param event - what you would pass as `event` to `sendMessage()`
 * @returns the problems, or an empty list if there are none
 */
export const validateEvent = (event: EventMessageOptions): ContentProblem[] => {
	const { location, startDate, endDate } = event
	const problems = [
		...checkText('name', event.name, EVENT.nameLength),
		...checkText('description', event.description, EVENT.textLength, false),
		...checkText('location.name', location?.name, EVENT.textLength, false),
		...checkText('location.address', location?.address, EVENT.textLength, false)
	]

	if (!isValidDate(startDate)) {
		problems.push({ field: 'startDate', problem: 'is not a date' })
	}

	if (endDate && !isValidDate(endDate)) {
		problems.push({ field: 'endDate', problem: 'is not a date' })
	} else if (endDate && isValidDate(startDate) && endDate < startDate) {
		problems.push({ field: 'endDate', problem: 'is before startDate' })
	}

	const hasLatitude = typeof location?.degreesLatitude === 'number'
	const hasLongitude = typeof location?.degreesLongitude === 'number'
	if (hasLatitude !== hasLongitude) {
		problems.push({ field: 'location', problem: 'needs both degreesLatitude and degreesLongitude, or neither' })
	}

	const { reminderOffsetSec } = event
	if (reminderOffsetSec !== undefined && (!Number.isInteger(reminderOffsetSec) || reminderOffsetSec < 0)) {
		problems.push({ field: 'reminderOffsetSec', problem: 'is not a whole number of seconds, 0 or more' })
	}

	if (event.messageSecret && event.messageSecret.length !== 32) {
		problems.push({ field: 'messageSecret', problem: 'is not 32 bytes long' })
	}

	return problems
}
