import { jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import { makeKnownGroups } from '../../Socket/known-groups'
import type { GroupMetadata, GroupParticipant } from '../../Types'
import type { BinaryNode } from '../../WABinary'

const GROUP = '120363000000001@g.us'
const OTHER = '120363000000002@g.us'

const people = (count: number): GroupParticipant[] =>
	Array.from({ length: count }, (_, i) => ({ id: `${100 + i}@lid` }))

const setup = (options?: { keepMs?: number; maxMembers?: number }) => {
	const ws = new EventEmitter()
	const endHandlers: (() => void)[] = []
	let participants = people(2)
	let extra: Partial<GroupMetadata> = {}
	const groupMetadata = jest.fn(
		async (id: string): Promise<GroupMetadata> => ({ id, subject: '', owner: undefined, participants, ...extra })
	)
	const groups = makeKnownGroups(
		{ ws, groupMetadata, registerConnectionEndHandler: handler => endHandlers.push(handler) },
		options
	)
	return {
		groups,
		groupMetadata,
		emit: (event: string, node: BinaryNode) => ws.emit(event, node),
		end: () => endHandlers.forEach(handler => handler()),
		answer: (list: GroupParticipant[], more: Partial<GroupMetadata> = {}) => {
			participants = list
			extra = more
		}
	}
}

const notification = (from: string, content?: BinaryNode[]): BinaryNode => ({
	tag: 'notification',
	attrs: { from, type: 'w:gp2' },
	content
})

describe('known groups', () => {
	it('asks once and gives the same list to later messages', async () => {
		const { groups, groupMetadata } = setup()
		const first = await groups.get(GROUP, false)
		const second = await groups.get(GROUP, false)
		expect(first.shared).toBe(false)
		expect(second).toEqual({ metadata: first.metadata, shared: true })
		expect(groupMetadata).toHaveBeenCalledTimes(1)
	})

	it('lets messages at the same time share one query', async () => {
		const { groups, groupMetadata } = setup()
		const results = await Promise.all([groups.get(GROUP, false), groups.get(GROUP, false)])
		expect(results.map(({ shared }) => shared)).toEqual([false, true])
		expect(groupMetadata).toHaveBeenCalledTimes(1)
	})

	describe('messages that wait for their turn, in a group whose list is not kept', () => {
		it('use the answer to a query that began after they were called, and no other', async () => {
			const { groups, groupMetadata, answer } = setup()
			answer(people(2), { isCommunityAnnounce: true })
			const [first, second] = [groups.wait(GROUP), groups.wait(GROUP)]
			const { metadata } = await groups.get(GROUP, false, first.since)
			const late = groups.wait(GROUP)
			expect(await groups.get(GROUP, false, second.since)).toEqual({ metadata, shared: false })
			expect(groupMetadata).toHaveBeenCalledTimes(1)
			await groups.get(GROUP, false, late.since)
			expect(groupMetadata).toHaveBeenCalledTimes(2)
			for (const { done } of [first, second, late]) done()
		})

		it('ask again after a change, also when it comes during the query', async () => {
			const { groups, groupMetadata, answer, emit } = setup()
			answer(people(2), { isCommunityAnnounce: true })
			const { since, done } = groups.wait(GROUP)
			const running = groups.get(GROUP, false, since)
			answer(people(3), { isCommunityAnnounce: true })
			emit('CB:notification,type:w:gp2', notification(GROUP))
			await running
			expect((await groups.get(GROUP, false, since)).metadata.participants).toHaveLength(3)
			emit('CB:notification,type:w:gp2', notification(GROUP))
			await groups.get(GROUP, false, since)
			expect(groupMetadata).toHaveBeenCalledTimes(3)
			// WhatsApp reports missed changes
			emit('CB:ib', { tag: 'ib', attrs: {}, content: [{ tag: 'dirty', attrs: { type: 'groups' } }] })
			await groups.get(GROUP, false, since)
			expect(groupMetadata).toHaveBeenCalledTimes(4)
			done()
		})

		it('leave nothing behind', async () => {
			const { groups, groupMetadata, answer } = setup()
			answer(people(2), { isCommunityAnnounce: true })
			const { since, done } = groups.wait(GROUP)
			await groups.get(GROUP, false, since)
			done()
			await groups.get(GROUP, false, since)
			expect(groupMetadata).toHaveBeenCalledTimes(2)
		})
	})

	it('asks again when told to, and keeps the newer list', async () => {
		const { groups, groupMetadata, answer } = setup()
		await groups.get(GROUP, false)
		answer(people(3))
		expect((await groups.get(GROUP, true)).metadata.participants).toHaveLength(3)
		expect((await groups.get(GROUP, false)).metadata.participants).toHaveLength(3)
		expect(groupMetadata).toHaveBeenCalledTimes(2)
	})

	const changes: [string, string, BinaryNode][] = [
		['a notification of the group', 'CB:notification,type:w:gp2', notification(GROUP)],
		[
			'a notification that names the group as changed',
			'CB:notification,type:w:gp2',
			notification('s.whatsapp.net', [
				{ tag: 'groups_dirty', attrs: {}, content: [{ tag: 'group', attrs: { jid: GROUP } }] }
			])
		],
		[
			'the sign that group changes were missed',
			'CB:ib',
			{ tag: 'ib', attrs: {}, content: [{ tag: 'dirty', attrs: { type: 'groups' } }] }
		],
		[
			'the same sign behind another one',
			'CB:ib',
			{
				tag: 'ib',
				attrs: {},
				content: ['account_sync', 'communities'].map(type => ({ tag: 'dirty', attrs: { type } }))
			}
		],
		[
			'leaving a group',
			'CB:iq,type:result',
			{
				tag: 'iq',
				attrs: { from: '@g.us', type: 'result' },
				content: [{ tag: 'leave', attrs: {}, content: [{ tag: 'group', attrs: { id: GROUP } }] }]
			}
		],
		[
			'joining a group with a link',
			'CB:iq,type:result',
			{ tag: 'iq', attrs: { from: '@g.us', type: 'result' }, content: [{ tag: 'group', attrs: { jid: GROUP } }] }
		],
		...['links', 'unlink', 'join_linked_group'].map((tag): [string, string, BinaryNode] => [
			`the answer to ${tag} from its community`,
			'CB:iq,type:result',
			{ tag: 'iq', attrs: { from: OTHER, type: 'result' }, content: [{ tag, attrs: {} }] }
		]),
		[
			'the answer to an own change',
			'CB:iq,type:result',
			{ tag: 'iq', attrs: { from: GROUP, type: 'result' }, content: [{ tag: 'add', attrs: {} }] }
		]
	]

	it.each(changes)('asks again after %s', async (_, event, node) => {
		const { groups, groupMetadata, emit, answer } = setup()
		await groups.get(GROUP, false)
		emit(event, node)
		answer(people(3))
		const { metadata, shared } = await groups.get(GROUP, false)
		expect(shared).toBe(false)
		expect(metadata.participants).toHaveLength(3)
		expect(groupMetadata).toHaveBeenCalledTimes(2)
	})

	it.each(changes)('does not keep an answer overtaken by %s', async (_, event, node) => {
		const { groups, groupMetadata, emit } = setup()
		const pending = groups.get(GROUP, false)
		emit(event, node)
		await pending
		expect((await groups.get(GROUP, false)).shared).toBe(false)
		expect((await groups.get(GROUP, false)).shared).toBe(true)
		expect(groupMetadata).toHaveBeenCalledTimes(2)
	})

	it('keeps the newer of two answers when the older one comes last', async () => {
		const { groups, groupMetadata, emit } = setup()
		let answerOld!: (metadata: GroupMetadata) => void
		groupMetadata.mockReturnValueOnce(new Promise(resolve => (answerOld = resolve)))
		const old = groups.get(GROUP, false)
		emit('CB:notification,type:w:gp2', notification(GROUP))
		const { metadata } = await groups.get(GROUP, false)
		answerOld({ id: GROUP, subject: '', owner: undefined, participants: [] })
		await old
		expect(await groups.get(GROUP, false)).toEqual({ metadata, shared: true })
	})

	it('keeps the list after stanzas that say nothing about the group', async () => {
		const { groups, groupMetadata, emit } = setup()
		await groups.get(GROUP, false)
		emit('CB:notification,type:w:gp2', notification(OTHER))
		emit('CB:ib', { tag: 'ib', attrs: {}, content: [{ tag: 'dirty', attrs: { type: 'account_sync' } }] })
		const answers: [string, BinaryNode][] = [
			[GROUP, { tag: 'group', attrs: { id: GROUP } }],
			['@g.us', { tag: 'groups', attrs: {} }],
			['@g.us', { tag: 'group', attrs: { id: OTHER } }],
			['s.whatsapp.net', { tag: 'devices', attrs: {} }]
		]
		for (const [from, child] of answers) {
			emit('CB:iq,type:result', { tag: 'iq', attrs: { from }, content: [child] })
		}

		expect((await groups.get(GROUP, false)).shared).toBe(true)
		expect(groupMetadata).toHaveBeenCalledTimes(1)
	})

	it('forgets a list on request and all of them when the connection ends', async () => {
		const { groups, groupMetadata, end } = setup()
		await groups.get(GROUP, false)
		await groups.get(OTHER, false)
		groups.forget(GROUP)
		await groups.get(GROUP, false)
		expect(groupMetadata).toHaveBeenCalledTimes(3)
		end()
		await groups.get(GROUP, false)
		await groups.get(OTHER, false)
		expect(groupMetadata).toHaveBeenCalledTimes(5)
	})

	it.each([
		['an announcement group of a community', people(2), { isCommunityAnnounce: true }],
		['a group with a bot', [...people(2), { id: '867051314767696@bot' }], {}]
	])('never keeps the list of %s', async (_, participants, more) => {
		const { groups, groupMetadata, answer } = setup()
		answer(participants, more)
		await groups.get(GROUP, false)
		expect((await groups.get(GROUP, false)).shared).toBe(false)
		expect(groupMetadata).toHaveBeenCalledTimes(2)
	})

	it('asks again after a failed query', async () => {
		const { groups, groupMetadata } = setup()
		groupMetadata.mockRejectedValueOnce(new Error('offline'))
		await expect(groups.get(GROUP, false)).rejects.toThrow('offline')
		expect((await groups.get(GROUP, false)).shared).toBe(false)
	})

	it('asks again once a list is too old', async () => {
		const { groups, groupMetadata } = setup({ keepMs: 1000 })
		const start = performance.now()
		const clock = jest.spyOn(performance, 'now').mockReturnValue(start)
		try {
			await groups.get(GROUP, false)
			clock.mockReturnValue(start + 999)
			expect((await groups.get(GROUP, false)).shared).toBe(true)
			clock.mockReturnValue(start + 1000)
			expect((await groups.get(GROUP, false)).shared).toBe(false)
			expect(groupMetadata).toHaveBeenCalledTimes(2)
		} finally {
			clock.mockRestore()
		}
	})

	it('drops the oldest lists above the limit and keeps none that is larger', async () => {
		const { groups, groupMetadata, answer } = setup({ maxMembers: 5 })
		await groups.get('1@g.us', false)
		await groups.get('2@g.us', false)
		await groups.get('3@g.us', false)
		expect((await groups.get('2@g.us', false)).shared).toBe(true)
		expect((await groups.get('3@g.us', false)).shared).toBe(true)
		expect((await groups.get('1@g.us', false)).shared).toBe(false)
		expect(groupMetadata).toHaveBeenCalledTimes(4)

		answer(people(6))
		await groups.get('4@g.us', false)
		expect((await groups.get('4@g.us', false)).shared).toBe(false)
		expect((await groups.get('1@g.us', false)).shared).toBe(true)
	})
})
