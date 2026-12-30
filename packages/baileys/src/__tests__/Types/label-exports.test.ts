import type {
	ChatLabelAssociation,
	ChatLabelAssociationActionBody,
	Label,
	LabelActionBody,
	LabelAssociation,
	LabelAssociationTypes,
	MessageLabelAssociation,
	MessageLabelAssociationActionBody
} from '../../index'
import * as baileys from '../../index'

describe('label types', () => {
	it('exports the label enums from the package root', () => {
		expect(baileys.LabelColor.Color1).toBe(0)
		expect(baileys.LabelColor.Color20).toBe(19)
		expect(baileys.LabelAssociationType.Chat).toBe('label_jid')
		expect(baileys.LabelAssociationType.Message).toBe('label_message')
	})

	it('exports the label types the events and socket methods use', () => {
		const label: Label = { id: '1', name: 'New customer', color: baileys.LabelColor.Color1, deleted: false }
		const edit: LabelActionBody = { id: '1', name: 'Paid' }
		const chat: ChatLabelAssociation = { type: baileys.LabelAssociationType.Chat, chatId: 'c', labelId: '1' }
		const message: MessageLabelAssociation = {
			type: baileys.LabelAssociationType.Message,
			chatId: 'c',
			messageId: 'm',
			labelId: '1'
		}
		const associations: LabelAssociation[] = [chat, message]
		const kinds: LabelAssociationTypes[] = associations.map(a => a.type)
		const chatBody: ChatLabelAssociationActionBody = { labelId: '1' }
		const messageBody: MessageLabelAssociationActionBody = { labelId: '1', messageId: 'm' }

		expect([label.id, edit.id, chatBody.labelId, messageBody.messageId]).toEqual(['1', '1', '1', 'm'])
		expect(kinds).toEqual(['label_jid', 'label_message'])
	})
})
