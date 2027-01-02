import P from 'pino'
import type { FormOptions, WAMessageContent } from '../../Types'
import { getBizNodeForMessage, getInteractiveResponse } from '../../Utils/interactive-messages'
import { generateWAMessageContent } from '../../Utils/messages'

const generate = (form: FormOptions) =>
	generateWAMessageContent(
		{ interactive: { body: 'Quick survey', form } },
		{ logger: P({ level: 'silent' }), upload: async () => ({ mediaUrl: '', directPath: '' }) }
	)

const rating = {
	type: 'choice' as const,
	id: 'rating',
	label: 'How was it?',
	options: [
		{ id: 'good', title: 'Good' },
		{ id: 'bad', title: 'Bad' }
	]
}
const contact = { type: 'text' as const, label: 'About you', fields: [{ id: 'name', label: 'Name', required: true }] }
const options = (count: number) => Array.from({ length: count }, (_, i) => ({ id: `${i}`, title: `Option ${i}` }))
const fields = (count: number) => Array.from({ length: count }, (_, i) => ({ id: `f${i}`, label: `Field ${i}` }))

const reply = (params: unknown, name = 'form_message'): WAMessageContent => ({
	interactiveResponseMessage: {
		body: { text: 'Sent' },
		nativeFlowResponseMessage: { name, version: 3, paramsJson: JSON.stringify(params) }
	}
})
const answersOf = (content: WAMessageContent) => {
	const response = getInteractiveResponse(content)
	return response?.type === 'native_flow' ? response.answers : undefined
}

describe('form message', () => {
	it('puts the whole form in the message', async () => {
		const { interactiveMessage } = await generate({
			button: 'Open form',
			steps: [{ ...rating, multiple: true, allowCustomAnswer: true, default: ['good'], button: 'Next' }, contact]
		})

		const flow = interactiveMessage!.nativeFlowMessage!
		expect(flow.messageVersion).toBe(1)
		expect(flow.buttons).toEqual([{ name: 'form_message', buttonParamsJson: '{"display_text":"Open form"}' }])
		expect(JSON.parse(flow.messageParamsJson!)).toEqual({
			version: '2',
			payload: {
				type: 'a2ui_form',
				data: {
					root: 'form',
					components: [
						{ id: 'form', component: 'form', children: ['rating', 'step_2'] },
						{
							id: 'rating',
							component: 'ChoicePicker',
							variant: 'multipleSelection',
							label: 'How was it?',
							options: rating.options,
							allow_custom_answer: true,
							default_id: ['good'],
							button: 'Next'
						},
						{
							id: 'step_2',
							component: 'InputFields',
							label: 'About you',
							fields: [{ id: 'name', label: 'Name', type: 'text', required: true }]
						}
					]
				}
			}
		})
	})

	it('shows pills with follow-up questions', async () => {
		const size = { id: 'size', label: 'Which size?', options: options(2), default: '1' }
		const { interactiveMessage } = await generate({
			button: 'Order',
			steps: [
				{
					type: 'pills',
					id: 'item',
					label: 'What would you like?',
					options: [
						{ id: 'shirt', title: 'Shirt', followUps: [size] },
						{ id: 'mug', title: 'Mug' }
					]
				}
			]
		})

		const { components } = JSON.parse(interactiveMessage!.nativeFlowMessage!.messageParamsJson!).payload.data
		expect(components[1]).toEqual({
			id: 'item',
			component: 'CompositePillWithChoicePicker',
			variant: 'mutuallyExclusive',
			label: 'What would you like?',
			allow_custom_answer: false,
			options: [
				{
					id: 'shirt',
					title: 'Shirt',
					children: [
						{
							id: 'size',
							component: 'ChoicePicker',
							variant: 'mutuallyExclusive',
							label: 'Which size?',
							options: options(2),
							allow_custom_answer: false,
							default_id: '1'
						}
					]
				},
				{ id: 'mug', title: 'Mug' }
			]
		})
	})

	it.each([
		['too many pills', { options: options(15) }, '1 to 14'],
		[
			'too many follow-ups',
			{ options: [{ id: 'a', title: 'A', followUps: [1, 2, 3, 4].map(n => ({ id: `q${n}`, options: options(1) })) }] },
			'up to 3'
		],
		[
			'follow-ups with multiple',
			{ multiple: true, options: [{ id: 'a', title: 'A', followUps: [{ id: 'q', options: options(1) }] }] },
			'multiple is set'
		],
		[
			'an ID used twice',
			{ options: [{ id: 'a', title: 'A', followUps: [{ id: 'item', options: options(1) }] }] },
			'"item" twice'
		]
	])('refuses pills with %s', async (_, step, error) => {
		await expect(
			generate({ button: 'Order', steps: [{ type: 'pills', id: 'item', label: 'What?', ...step }] })
		).rejects.toThrow(error)
	})

	it('names the flow, also when a retry rebuilds the message', async () => {
		const message = await generate({ button: 'Open form', steps: [rating] })
		const node = {
			tag: 'biz',
			attrs: {},
			content: [
				{
					tag: 'interactive',
					attrs: { type: 'native_flow', v: '1' },
					content: [{ tag: 'native_flow', attrs: { name: 'form_message' } }]
				}
			]
		}
		expect(getBizNodeForMessage(message)).toEqual(node)
		expect(getBizNodeForMessage(structuredClone(message))).toEqual(node)
	})

	it('keeps its own IDs apart from the IDs of the questions', async () => {
		const { interactiveMessage } = await generate({
			button: 'Open form',
			steps: [{ ...rating, id: 'form' }, { ...rating, id: 'step_3' }, contact]
		})
		const { root, components } = JSON.parse(interactiveMessage!.nativeFlowMessage!.messageParamsJson!).payload.data
		expect(root).toBe('form_')
		expect(components.map((c: { id: string }) => c.id)).toEqual(['form_', 'form', 'step_3', 'step_3_'])
	})

	it.each<[string, FormOptions['steps']]>([
		['3 steps', [rating, { ...rating, id: 'again' }, contact]],
		['100 options', [{ ...rating, options: options(100) }]],
		['5 fields', [{ ...contact, fields: fields(5) }]],
		['a default of 128 characters', [{ ...contact, fields: [{ id: 'a', label: 'A', default: 'x'.repeat(128) }] }]]
	])('takes %s', async (_, steps) => {
		await expect(generate({ button: 'Open form', steps })).resolves.toBeDefined()
	})

	it.each<[string, FormOptions['steps'], RegExp]>([
		['no steps', [], /1 to 3, got 0/],
		['4 steps', [rating, contact, { ...rating, id: 'c' }, { ...rating, id: 'd' }], /1 to 3, got 4/],
		['no options', [{ ...rating, options: [] }], /1 to 100, got 0/],
		['101 options', [{ ...rating, options: options(101) }], /1 to 100, got 101/],
		['6 fields', [{ ...contact, fields: fields(6) }], /1 to 5, got 6/],
		['a long default', [{ ...contact, fields: [{ id: 'a', label: 'A', default: 'x'.repeat(129) }] }], /up to 128/],
		['the same ID twice', [rating, { ...contact, fields: [{ id: 'rating', label: 'A' }] }], /"rating" twice/],
		['the same option twice', [{ ...rating, options: [...options(1), ...options(1)] }], /option ID "0" twice/],
		['an empty ID', [{ ...rating, id: '' }], /can't be empty/],
		['a reserved ID', [{ ...rating, id: '__proto__' }], /__proto__/],
		['an empty question', [{ ...rating, label: ' ' }], /label of step 1/],
		['two defaults for one answer', [{ ...rating, default: ['good', 'bad'] }], /one default/],
		['an unknown default', [{ ...rating, default: 'other' }], /"other" is not an option/],
		['an unknown step', [{ ...rating, type: 'date' } as never], /Unknown form step type "date"/]
	])('refuses %s', async (_, steps, error) => {
		await expect(generate({ button: 'Open form', steps })).rejects.toThrow(error)
	})

	it('refuses a form next to buttons', async () => {
		await expect(
			generateWAMessageContent(
				{ interactive: { form: { button: 'Open', steps: [rating] }, nativeFlow: { buttons: [] } } },
				{ logger: P({ level: 'silent' }), upload: async () => ({ mediaUrl: '', directPath: '' }) }
			)
		).rejects.toThrow('Set exactly one of')
	})

	it('reads the answers of WhatsApp Web and of the phone apps', () => {
		const answers = { rating: 'good', topics: ['docs'], name: 'Ana' }
		expect(answersOf(reply(answers))).toEqual(answers)
		expect(answersOf(reply({ response: JSON.stringify(answers) }))).toEqual(answers)
		expect(answersOf(reply({}))).toEqual({})
	})

	it.each(['response', '__proto__'])('refuses the reserved ID "%s"', async id => {
		const error = { output: { statusCode: 400 } }
		await expect(generate({ button: 'Open form', steps: [{ ...rating, id }] })).rejects.toMatchObject(error)
		const text = { ...contact, fields: [{ id, label: 'Name' }] }
		await expect(generate({ button: 'Open form', steps: [text] })).rejects.toMatchObject(error)
	})

	it('keeps the mixed name for a raw form with bizMode "compat"', async () => {
		const send = (bizMode?: 'compat') =>
			generateWAMessageContent(
				{
					interactive: {
						body: 'Quick survey',
						nativeFlow: { buttons: [{ name: 'form_message', params: {} }], bizMode }
					}
				},
				{ logger: P({ level: 'silent' }), upload: async () => ({ mediaUrl: '', directPath: '' }) }
			)
		const mixed = JSON.stringify(getBizNodeForMessage(await send('compat')))
		expect(mixed).toContain('"name":"mixed"')
		expect(mixed).toContain('"v":"9"')
		expect(JSON.stringify(getBizNodeForMessage(await send()))).toContain('"name":"form_message"')
	})

	it('gives no answers for something else', () => {
		expect(answersOf(reply({ rating: 1 }))).toBeUndefined()
		expect(answersOf(reply(['good']))).toBeUndefined()
		expect(answersOf(reply({ rating: 'good' }, 'galaxy_message'))).toBeUndefined()
		expect(getInteractiveResponse(reply({ id: 'a' }, 'menu_options'))).not.toHaveProperty('answers')
	})
})
