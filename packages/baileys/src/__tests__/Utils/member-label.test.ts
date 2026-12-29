import { EventEmitter } from 'events'
import type { CoreEventSink } from '../../Types'
import { publishHistoryMemberLabels, publishMemberLabel } from '../../Utils/member-label'

const groupId = '120363000000000000@g.us'
const lid = '1234567890@lid'
const pn = '15550000001@s.whatsapp.net'

describe('the order of member tags', () => {
	it('learns the other address of a member from an edit that comes too late', () => {
		const events = new EventEmitter()
		const labels: string[] = []
		events.on('group.member-tag.update', ({ label }) => labels.push(label))
		const ev = events as unknown as CoreEventSink

		publishMemberLabel(ev, { groupId, participant: lid, label: 'new', labelTimestamp: 30 })
		publishMemberLabel(ev, { groupId, participant: lid, participantAlt: pn, label: 'late', labelTimestamp: 20 })
		const snapshot = (label: string, labelTimestamp: number) =>
			publishHistoryMemberLabels(ev, [
				{ id: groupId, participant: [{ userJid: pn, memberLabel: { label, labelTimestamp } }] }
			] as never)
		snapshot('older', 25)
		expect(labels).toEqual(['new'])

		snapshot('newer', 31)
		expect(labels).toEqual(['new', 'newer'])
	})
})
