import { EventEmitter } from 'events'
import type { CoreEventSink } from '../../Types'
import { publishHistoryMemberLabels, publishMemberLabel } from '../../Utils/member-label'

const groupId = '120363000000000000@g.us'
const lid = '1234567890@lid'
const pn = '15550000001@s.whatsapp.net'

describe('the order of member tags', () => {
	it('matches copies by edit ID across known addresses without merging distinct edits or members', () => {
		const events = new EventEmitter()
		const labels: string[] = []
		events.on('group.member-tag.update', ({ label }) => labels.push(label))
		const ev = events as unknown as CoreEventSink
		const change = { groupId, participant: lid, label: 'Tag', labelTimestamp: 30 }
		publishMemberLabel(ev, change, false, 'A')
		publishMemberLabel(ev, { ...change, participantAlt: pn }, false, 'A')
		publishMemberLabel(ev, { ...change, participant: pn }, false, 'A')
		expect(labels).toEqual(['Tag'])

		publishMemberLabel(ev, change, false, 'B')
		publishMemberLabel(ev, { ...change, participant: '222@lid', label: 'Other' }, false, 'A')
		publishMemberLabel(ev, { ...change, groupId: '123@g.us', label: 'Group' }, false, 'A')
		expect(labels).toEqual(['Tag', 'Tag', 'Other', 'Group'])

		const other = new EventEmitter()
		other.on('group.member-tag.update', () => labels.push('Socket'))
		publishMemberLabel(other, change, false, 'A')
		expect(labels.at(-1)).toBe('Socket')
	})

	it('links a second address from a duplicate so history cannot restore a cleared tag', () => {
		const events = new EventEmitter()
		const labels: string[] = []
		events.on('group.member-tag.update', ({ label }) => labels.push(label))
		const original = { groupId, participant: lid, label: 'Old', labelTimestamp: 30 }

		publishMemberLabel(events, original, false, 'A')
		publishMemberLabel(events, { ...original, label: '', labelTimestamp: 31 }, false, 'B')
		publishMemberLabel(events, { ...original, participantAlt: pn }, false, 'A')
		publishHistoryMemberLabels(events, [
			{ id: groupId, participant: [{ userJid: pn, memberLabel: { label: 'Old', labelTimestamp: 30 } }] }
		] as never)

		expect(labels).toEqual(['Old', ''])
	})

	it('accepts a timestamped clear after rejecting an untimed copy of the same edit', () => {
		const events = new EventEmitter()
		const labels: string[] = []
		events.on('group.member-tag.update', ({ label }) => labels.push(label))
		const clear = { groupId, participant: lid, label: '' }

		publishMemberLabel(events, { ...clear, label: 'Old', labelTimestamp: 30 }, false, 'A')
		publishMemberLabel(events, clear, false, 'B')
		expect(labels).toEqual(['Old'])

		publishMemberLabel(events, { ...clear, messageTimestamp: 31 }, false, 'B')
		publishMemberLabel(events, { ...clear, messageTimestamp: 31 }, false, 'B')
		expect(labels).toEqual(['Old', ''])
	})

	it('does not advance the edit time when a duplicate has a later delivery timestamp', () => {
		const events = new EventEmitter()
		const labels: string[] = []
		events.on('group.member-tag.update', ({ label }) => labels.push(label))
		const original = { groupId, participant: lid, label: 'Old', messageTimestamp: 30 }

		publishMemberLabel(events, original, false, 'A')
		publishMemberLabel(events, { ...original, label: '', messageTimestamp: 31 }, false, 'B')
		publishMemberLabel(events, { ...original, participantAlt: pn, messageTimestamp: 40 }, false, 'A')
		publishMemberLabel(events, { ...original, participant: pn, label: 'New', messageTimestamp: 32 }, false, 'C')

		expect(labels).toEqual(['Old', '', 'New'])
	})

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
