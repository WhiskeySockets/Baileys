import { Boom } from '@hapi/boom'
import type { proto } from 'protococktail'
import type { FormAnswers, FormFollowUp, FormOptions, FormPill, FormPillStep, FormTextStep } from '../Types'

/** Button and flow name of a form that travels inside the message (WAWebInteractiveMessagesNativeFlowName) */
export const FORM_NATIVE_FLOW = 'form_message'

// WAWebMultiStepFormTypes
const FORM_VERSION = '2'
const FORM_PAYLOAD_TYPE = 'a2ui_form'
const MAX_STEPS = 3
const MAX_CHOICE_OPTIONS = 100
const MAX_PILLS = 14
const MAX_FOLLOW_UPS = 3
const MAX_TEXT_FIELDS = 5
const MAX_DEFAULT_LENGTH = 128

// WhatsApp refuses the first one. The second one is where the phone apps put all answers.
const RESERVED_IDS: ReadonlySet<string> = new Set(['__proto__', 'response'])

const invalid = (message: string) => new Boom(message, { statusCode: 400 })

const assertCount = (count: number, max: number, what: string) => {
	if (count < 1 || count > max) {
		throw invalid(`${what} from 1 to ${max}, got ${count}`)
	}
}

const assertText = (value: string | undefined, what: string) => {
	if (typeof value !== 'string' || !value.trim()) {
		throw invalid(`${what} can't be empty`)
	}
}

const buildChoice = (step: FormFollowUp & { button?: string }, maxOptions = MAX_CHOICE_OPTIONS) => {
	assertCount(step.options.length, maxOptions, `Question "${step.id}" takes options`)
	const optionIds = new Set<string>()
	for (const { id, title } of step.options) {
		assertText(id, `An option ID of question "${step.id}"`)
		assertText(title, `The title of option "${id}"`)
		if (optionIds.has(id)) {
			throw invalid(`Question "${step.id}" has the option ID "${id}" twice`)
		}

		optionIds.add(id)
	}

	const defaults = step.default === undefined ? [] : [step.default].flat()
	if (defaults.length > 1 && !step.multiple) {
		throw invalid(`Question "${step.id}" takes one default, unless multiple is set`)
	}

	const unknown = defaults.find(id => !optionIds.has(id))
	if (unknown !== undefined) {
		throw invalid(`The default "${unknown}" is not an option of question "${step.id}"`)
	}

	return {
		id: step.id,
		component: 'ChoicePicker',
		variant: step.multiple ? 'multipleSelection' : 'mutuallyExclusive',
		label: step.label,
		options: step.options.map(({ id, title }) => ({ id, title })),
		allow_custom_answer: step.allowCustomAnswer ?? false,
		default_id: step.default,
		button: step.button
	}
}

const followUpsOf = (pill: FormPill) => pill.followUps ?? []

const buildPills = (step: FormPillStep) => {
	const pills = buildChoice(step, MAX_PILLS)
	const options = step.options.map(pill => {
		const followUps = followUpsOf(pill)
		if (followUps.length > MAX_FOLLOW_UPS) {
			throw invalid(`Pill "${pill.id}" takes up to ${MAX_FOLLOW_UPS} follow-up questions`)
		}

		if (followUps.length && step.multiple) {
			throw invalid(`Question "${step.id}" can't have follow-up questions, because multiple is set`)
		}

		const children = followUps.map(followUp => buildChoice(followUp))
		return { id: pill.id, title: pill.title, ...(children.length ? { children } : {}) }
	})
	return { ...pills, component: 'CompositePillWithChoicePicker', options }
}

/** Everything that has an answer of its own */
const answersOf = (step: FormOptions['steps'][number]): { id: string }[] => {
	switch (step.type) {
		case 'text':
			return step.fields
		case 'pills':
			return [step, ...step.options.flatMap(followUpsOf)]
		default:
			return [step]
	}
}

const buildText = (step: FormTextStep, id: string) => {
	assertCount(step.fields.length, MAX_TEXT_FIELDS, 'A text step takes fields')
	return {
		id,
		component: 'InputFields',
		label: step.label,
		fields: step.fields.map(field => {
			assertText(field.label, `The label of field "${field.id}"`)
			if (field.default !== undefined && field.default.trim().length > MAX_DEFAULT_LENGTH) {
				throw invalid(`The default of field "${field.id}" takes up to ${MAX_DEFAULT_LENGTH} characters`)
			}

			return {
				id: field.id,
				label: field.label,
				type: 'text',
				required: field.required ?? false,
				default: field.default
			}
		}),
		button: step.button
	}
}

/**
 * Builds the native flow of a form, with the limits of WAWebMultiStepFormPayloadParser: a client shows
 * nothing at all when one part of the form is invalid, so every limit is an error here.
 */
export const buildFormNativeFlow = (form: FormOptions): proto.Message.InteractiveMessage.INativeFlowMessage => {
	assertText(form.button, 'The button of a form')
	assertCount(form.steps.length, MAX_STEPS, 'A form takes steps')

	const ids = new Set<string>()
	for (const { id } of form.steps.flatMap(answersOf)) {
		assertText(id, 'The ID of a question')
		if (RESERVED_IDS.has(id)) {
			throw invalid(`"${id}" can't be the ID of a question`)
		}

		if (ids.has(id)) {
			throw invalid(`The form has the ID "${id}" twice`)
		}

		ids.add(id)
	}

	// The form itself and its text steps need IDs too, but they never show up in the answers
	const makeId = (base: string) => {
		let id = base
		while (ids.has(id)) {
			id += '_'
		}

		ids.add(id)
		return id
	}

	const root = makeId('form')
	const steps = form.steps.map((step, index) => {
		assertText(step.label, `The label of step ${index + 1}`)
		switch (step.type) {
			case 'choice':
				return buildChoice(step)
			case 'pills':
				return buildPills(step)
			case 'text':
				return buildText(step, makeId(`step_${index + 1}`))
			default:
				throw invalid(`Unknown form step type "${(step as { type: string }).type}"; use choice, pills or text`)
		}
	})

	return {
		buttons: [{ name: FORM_NATIVE_FLOW, buttonParamsJson: JSON.stringify({ display_text: form.button }) }],
		messageParamsJson: JSON.stringify({
			version: FORM_VERSION,
			payload: {
				type: FORM_PAYLOAD_TYPE,
				data: { root, components: [{ id: root, component: 'form', children: steps.map(({ id }) => id) }, ...steps] }
			}
		}),
		messageVersion: 1
	}
}

const isAnswers = (value: unknown): value is FormAnswers =>
	!!value &&
	typeof value === 'object' &&
	!Array.isArray(value) &&
	Object.values(value).every(
		answer => typeof answer === 'string' || (Array.isArray(answer) && answer.every(item => typeof item === 'string'))
	)

/**
 * Reads the answers of a form. WA Web sends them as they are (WAWebMultiStepFormResponseUtils.sendFormResponse).
 * Other clients put them as JSON in `response`.
 */
export const parseFormAnswers = (params: unknown): FormAnswers | undefined => {
	if (!isAnswers(params)) {
		return undefined
	}

	if (Object.keys(params).length === 1 && typeof params.response === 'string') {
		try {
			const inner: unknown = JSON.parse(params.response)
			if (isAnswers(inner)) {
				return inner
			}
		} catch {
			// not the wrapper of a phone app
		}
	}

	return params
}
