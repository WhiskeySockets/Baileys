import { Boom } from '@hapi/boom'
import { extractGroupAdminReports, extractGroupMetadata } from '../../Socket/groups'
import type { BinaryNode } from '../../WABinary'

const minimalGroupNode = (overrides: Partial<BinaryNode['attrs']> = {}): BinaryNode => ({
	tag: 'group',
	attrs: {
		id: '120363000000000000',
		creation: '1700000000',
		s_t: '1700000000',
		subject: 'Test Group',
		...overrides
	},
	content: []
})

describe('extractGroupMetadata', () => {
	it('parses a valid <group> node', () => {
		const result: BinaryNode = {
			tag: 'iq',
			attrs: { type: 'result' },
			content: [minimalGroupNode()]
		}

		const meta = extractGroupMetadata(result)

		expect(meta.id).toBe('120363000000000000@g.us')
		expect(meta.subject).toBe('Test Group')
	})

	it('keeps the @-suffix when group id already contains it', () => {
		const result: BinaryNode = {
			tag: 'iq',
			attrs: { type: 'result' },
			content: [minimalGroupNode({ id: '120363000000000000@g.us' })]
		}

		expect(extractGroupMetadata(result).id).toBe('120363000000000000@g.us')
	})

	it('throws Boom with the server <error> code+text when no <group> is present', () => {
		const result: BinaryNode = {
			tag: 'iq',
			attrs: { type: 'error' },
			content: [
				{
					tag: 'error',
					attrs: { code: '403', text: 'forbidden' }
				}
			]
		}

		const captured = captureThrow(() => extractGroupMetadata(result))
		expect(captured).toBeInstanceOf(Boom)
		expect((captured as Boom).output.statusCode).toBe(403)
		expect((captured as Error).message).toBe('forbidden')
	})

	it('falls back to a generic Boom when neither <group> nor <error> is present', () => {
		const result: BinaryNode = { tag: 'iq', attrs: { type: 'result' }, content: [] }

		expect(() => extractGroupMetadata(result)).toThrow(/missing <group>/)
	})

	it('throws when the <group> node lacks an id', () => {
		const group = minimalGroupNode()
		delete (group.attrs as Record<string, string>).id
		const result: BinaryNode = { tag: 'iq', attrs: { type: 'result' }, content: [group] }

		expect(() => extractGroupMetadata(result)).toThrow(/missing group id/)
	})

	it('uses default code 500 when <error> has no code attribute', () => {
		const result: BinaryNode = {
			tag: 'iq',
			attrs: { type: 'error' },
			content: [{ tag: 'error', attrs: {} }]
		}

		const captured = captureThrow(() => extractGroupMetadata(result))
		expect((captured as Boom).output.statusCode).toBe(500)
	})

	it('leaves optional numeric timestamps undefined instead of NaN when omitted', () => {
		const group: BinaryNode = {
			tag: 'group',
			attrs: { id: '120363000000000000', subject: 'No Timestamps' },
			content: [{ tag: 'description', attrs: { id: 'd1' }, content: [{ tag: 'body', attrs: {}, content: 'Hi' }] }]
		}

		const meta = extractGroupMetadata({ tag: 'iq', attrs: { type: 'result' }, content: [group] })
		expect(meta.subjectTime).toBeUndefined()
		expect(meta.creation).toBeUndefined()
		expect(meta.descTime).toBeUndefined()
	})
})

describe('extractGroupMetadata member_share_group_history_mode', () => {
	it.each(['admin_share', 'all_member_share', 'all_member_share_toggle_on'] as const)('reads %s', mode => {
		const group = minimalGroupNode()
		group.content = [{ tag: 'member_share_group_history_mode', attrs: {}, content: Buffer.from(mode) }]
		const meta = extractGroupMetadata({ tag: 'iq', attrs: { type: 'result' }, content: [group] })
		expect(meta.memberShareGroupHistoryMode).toBe(mode)
	})

	it('leaves the field out when the server does not send it', () => {
		const meta = extractGroupMetadata({ tag: 'iq', attrs: { type: 'result' }, content: [minimalGroupNode()] })
		expect('memberShareGroupHistoryMode' in meta).toBe(false)
	})
})

describe('extractGroupMetadata allow_admin_reports', () => {
	it('is true when the server sends the node', () => {
		const group = minimalGroupNode()
		group.content = [{ tag: 'allow_admin_reports', attrs: {} }]
		const meta = extractGroupMetadata({ tag: 'iq', attrs: { type: 'result' }, content: [group] })
		expect(meta.allowAdminReports).toBe(true)
	})

	it('is false when the server does not send it', () => {
		const meta = extractGroupMetadata({ tag: 'iq', attrs: { type: 'result' }, content: [minimalGroupNode()] })
		expect(meta.allowAdminReports).toBe(false)
	})
})

describe('extractGroupAdminReports', () => {
	it('parses reported messages and their reporters', () => {
		const result: BinaryNode = {
			tag: 'iq',
			attrs: { type: 'result' },
			content: [
				{
					tag: 'reports',
					attrs: {},
					content: [
						{
							tag: 'report',
							attrs: { message_id: 'ABC123' },
							content: [
								{ tag: 'reporter', attrs: { jid: '123@s.whatsapp.net', timestamp: '1700000000' } },
								{ tag: 'reporter', attrs: { jid: '456@lid', timestamp: '1700000060' } }
							]
						},
						{ tag: 'report', attrs: { message_id: 'DEF456' }, content: [] }
					]
				}
			]
		}

		expect(extractGroupAdminReports(result)).toEqual([
			{
				messageId: 'ABC123',
				reporters: [
					{ jid: '123@s.whatsapp.net', timestamp: 1700000000 },
					{ jid: '456@lid', timestamp: 1700000060 }
				]
			},
			{ messageId: 'DEF456', reporters: [] }
		])
	})

	it('returns an empty list when there are no reports', () => {
		expect(extractGroupAdminReports({ tag: 'iq', attrs: { type: 'result' }, content: [] })).toEqual([])
		expect(
			extractGroupAdminReports({
				tag: 'iq',
				attrs: { type: 'result' },
				content: [{ tag: 'reports', attrs: {}, content: [{ tag: 'report', attrs: {} }] }]
			})
		).toEqual([])
	})
})

describe('extractGroupMetadata suspended', () => {
	it('is set when the group info carries <suspended/>', () => {
		const group = minimalGroupNode()
		group.content = [{ tag: 'suspended', attrs: {} }]
		const meta = extractGroupMetadata({ tag: 'iq', attrs: { type: 'result' }, content: [group] })
		expect(meta.suspended).toBe(true)
	})

	it('is false otherwise', () => {
		const meta = extractGroupMetadata({ tag: 'iq', attrs: { type: 'result' }, content: [minimalGroupNode()] })
		expect(meta.suspended).toBe(false)
	})
})

const captureThrow = (fn: () => unknown): unknown => {
	try {
		fn()
	} catch (err) {
		return err
	}

	throw new Error('expected function to throw')
}

describe('group child selection', () => {
	it('keeps the first settings and the original participant order across repeated reads', () => {
		const group = minimalGroupNode()
		const children: BinaryNode[] = [
			{ tag: 'ephemeral', attrs: { expiration: '12', trigger: '1' } },
			{ tag: 'participant', attrs: { jid: '4:0@hosted.lid' } },
			{ tag: 'member_link_mode', attrs: {}, content: Buffer.from('admin_link') },
			{ tag: 'ephemeral', attrs: { expiration: '24', trigger: '2' } },
			{ tag: 'participant', attrs: { jid: '5@hosted', lid: '6@lid' } },
			{ tag: 'member_link_mode', attrs: {}, content: 'all_member_link' }
		]
		group.content = children
		const result = { tag: 'iq', attrs: {}, content: [group] }
		const first = extractGroupMetadata(result)
		expect(first).toMatchObject({
			size: 2,
			ephemeralDuration: 12,
			ephemeralTrigger: 1,
			memberLinkMode: 'admin_link',
			participants: [{ id: '4:0@hosted.lid' }, { id: '5@hosted', lid: '6@lid' }]
		})
		expect(first.participants[0]?.phoneNumber).toBeUndefined()
		// Binary node accessors reuse the index of the original children.
		children.reverse()
		expect(extractGroupMetadata(result)).toStrictEqual(first)
	})
})
