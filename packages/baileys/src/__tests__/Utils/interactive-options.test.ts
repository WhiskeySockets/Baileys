import { proto } from '../../../WAProto/index.js'
import {
	buildNativeFlowButton,
	buildNativeFlowResponse,
	getInteractiveOptions,
	getInteractiveResponse
} from '../../Utils/interactive-messages'
import { generateWAMessageFromContent } from '../../Utils/messages'

describe('getInteractiveOptions', () => {
	it('reads list rows in section order from a wrapped incoming message', () => {
		const listMessage = {
			listType: proto.Message.ListMessage.ListType.SINGLE_SELECT,
			sections: [
				{ title: 'Hot', rows: [{ rowId: 'hot-tea', title: 'Tea' }, { title: 'Missing ID' }] },
				{
					title: 'Cold',
					rows: [
						{ rowId: 'iced-tea', title: 'Tea' },
						{ rowId: 'water', title: 'Water' }
					]
				}
			]
		}
		const menu = proto.WebMessageInfo.create({
			key: { id: 'menu' },
			message: { ephemeralMessage: { message: { viewOnceMessage: { message: { listMessage } } } } }
		})

		expect(getInteractiveOptions(menu)).toEqual([
			{ type: 'list', id: 'hot-tea', label: 'Tea' },
			{ type: 'list', id: 'iced-tea', label: 'Tea' },
			{ type: 'list', id: 'water', label: 'Water' }
		])
	})

	it('keeps original button indices and reads nested native flows instead of their launcher text', () => {
		const paramsJson = JSON.stringify({ sections: [{ rows: [{ id: 'tea', title: 'Tea' }] }] })
		const buttons = [
			{ buttonId: ' ', buttonText: { displayText: 'Missing ID' } },
			{ buttonId: 'yes', buttonText: { displayText: 'Yes' } },
			{
				type: proto.Message.ButtonsMessage.Button.Type.NATIVE_FLOW,
				buttonId: 'menu',
				buttonText: { displayText: 'Choose a drink' },
				nativeFlowInfo: { name: 'single_select', paramsJson }
			}
		]
		expect(getInteractiveOptions({ buttonsMessage: { buttons } })).toEqual([
			{ type: 'buttons', id: 'yes', label: 'Yes', index: 1 },
			{ type: 'single_select', id: 'tea', label: 'Tea' }
		])
	})

	it('skips malformed native flows, sections and rows without losing valid selections', () => {
		const sections = [
			null,
			{ rows: 'invalid' },
			{ rows: [null, { id: 4, title: 'Four' }, { id: 's', title: 'Small' }] },
			{
				rows: [
					{ id: 'm', title: ' ' },
					{ id: 'l', title: 'Large' }
				]
			}
		]
		const buttons = [
			{ name: 'single_select', buttonParamsJson: '{' },
			{ name: 'single_select', buttonParamsJson: '{"sections":{}}' },
			{ name: 'single_select', buttonParamsJson: JSON.stringify({ title: 'Sizes', sections }) }
		]
		expect(getInteractiveOptions({ interactiveMessage: { nativeFlowMessage: { buttons } } })).toEqual([
			{ type: 'single_select', id: 's', label: 'Small' },
			{ type: 'single_select', id: 'l', label: 'Large' }
		])
	})

	it('recognises native quick replies by flow name and preserves the button index', () => {
		const buttonParamsJson = JSON.stringify({ id: 'yes', display_text: 'Yes' })
		const buttons = ['form_message', 'cta_url', 'quick_reply'].map(name => ({ name, buttonParamsJson }))
		expect(getInteractiveOptions({ interactiveMessage: { nativeFlowMessage: { buttons } } })).toEqual([
			{ type: 'quick_reply', id: 'yes', label: 'Yes', index: 2 }
		])
	})

	it('returns no options for missing content, text or an answer to a menu', () => {
		expect(getInteractiveOptions(null)).toEqual([])
		expect(getInteractiveOptions(undefined)).toEqual([])
		expect(getInteractiveOptions({ conversation: 'Tea' })).toEqual([])
		const nativeFlowResponseMessage = { name: 'single_select', paramsJson: '{"id":"tea"}' }
		expect(getInteractiveOptions({ interactiveResponseMessage: { nativeFlowResponseMessage } })).toEqual([])
	})

	it('ignores product lists even when they include rows', () => {
		const sections = [{ rows: [{ rowId: 'tea', title: 'Tea' }] }]
		const listMessage = { listType: proto.Message.ListMessage.ListType.PRODUCT_LIST, sections }
		expect(getInteractiveOptions({ listMessage })).toEqual([])
	})

	it('quotes the menu and sends the selected single_select ID in the original chat', () => {
		const jid = '100@s.whatsapp.net'
		const sections = [{ rows: [{ id: 'iced-tea', title: 'Tea' }] }]
		const button = buildNativeFlowButton({ type: 'single_select', title: 'Drinks', sections })
		const menu = {
			key: { remoteJid: jid, id: 'menu' },
			message: { interactiveMessage: { nativeFlowMessage: { buttons: [button] } } }
		}
		const [option] = getInteractiveOptions(menu)
		if (option?.type !== 'single_select') {
			throw new Error('Expected a single_select row')
		}

		const interactiveResponseMessage = buildNativeFlowResponse({
			name: option.type,
			params: { id: option.id },
			body: option.label
		})
		const response = generateWAMessageFromContent(
			menu.key.remoteJid,
			{ interactiveResponseMessage },
			{
				userJid: '200@s.whatsapp.net',
				quoted: menu
			}
		)
		expect(response.key.remoteJid).toBe(jid)
		expect(getInteractiveOptions(response)).toEqual([])
		expect(getInteractiveResponse(response)).toMatchObject({
			name: 'single_select',
			id: 'iced-tea',
			text: 'Tea',
			quotedId: 'menu',
			quotedParticipant: jid
		})
	})
})
