import { jest } from '@jest/globals'
import type { SocketConfig } from '../../Types'
import type { BinaryNode } from '../../WABinary'

const query = jest.fn<(node: BinaryNode) => Promise<BinaryNode>>()

jest.unstable_mockModule('../../Socket/groups', () => ({
	makeGroupsSocket: () => ({ query, generateMessageTag: () => 'tag-1' })
}))

const { makeNewsletterSocket } = await import('../../Socket/newsletter')
const { default: mexData } = await import('protococktail/mex')

const CHANNEL = '120363000000000000@newsletter'
const USER = '100000000000001@lid'

const mexReply = (data: unknown): BinaryNode => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{ tag: 'result', attrs: {}, content: Buffer.from(JSON.stringify({ data })) }]
})

const sentRequest = () => {
	expect(query).toHaveBeenCalledTimes(1)
	const [child] = query.mock.calls[0]![0].content as BinaryNode[]
	const { variables } = JSON.parse((child!.content as Buffer).toString())
	return { id: child!.attrs.query_id, variables }
}

describe('channel requests', () => {
	const sock = makeNewsletterSocket({} as SocketConfig)

	beforeEach(() => query.mockReset())

	// the operation names are those of the persisted requests in WhatsApp Web
	it.each([
		{
			operation: 'WAWebMexCreateNewsletterJobMutation',
			root: 'xwa2_newsletter_create',
			reply: { id: CHANNEL },
			run: () => sock.newsletterCreate('Name', 'Text'),
			variables: { input: { name: 'Name', description: 'Text', picture: null } }
		},
		{
			operation: 'WAWebMexFetchNewsletterAdminInfoJobQuery',
			root: 'xwa2_newsletter_admin',
			reply: { id: CHANNEL, admin_count: 3 },
			run: () => sock.newsletterAdminCount(CHANNEL),
			variables: { newsletter_id: CHANNEL },
			result: 3
		},
		{
			operation: 'WAWebMexUpdateNewsletterUserSettingJobMutation',
			root: 'xwa2_newsletter_update_user_setting',
			reply: { id: CHANNEL, state: { type: 'ACTIVE' } },
			run: () => sock.newsletterMute(CHANNEL),
			variables: { input: { newsletter_id: CHANNEL, type: 'MUTE_ADMIN_ACTIVITY', value: 'ON' } }
		},
		{
			operation: 'WAWebMexUpdateNewsletterUserSettingJobMutation',
			root: 'xwa2_newsletter_update_user_setting',
			reply: { id: CHANNEL, state: { type: 'ACTIVE' } },
			run: () => sock.newsletterUnmute(CHANNEL),
			variables: { input: { newsletter_id: CHANNEL, type: 'MUTE_ADMIN_ACTIVITY', value: 'OFF' } }
		},
		{
			operation: 'WAWebMexChangeNewsletterOwnerJobMutation',
			root: 'xwa2_newsletter_change_owner',
			reply: { id: CHANNEL },
			run: () => sock.newsletterChangeOwner(CHANNEL, USER),
			variables: { newsletter_id: CHANNEL, user_id: USER }
		},
		{
			operation: 'WAWebMexDemoteNewsletterAdminJobMutation',
			root: 'xwa2_newsletter_admin_demote',
			reply: { id: CHANNEL },
			run: () => sock.newsletterDemote(CHANNEL, USER),
			variables: { newsletter_id: CHANNEL, user_id: USER }
		}
	])('sends $operation', async ({ operation, root, reply, run, variables, result }) => {
		query.mockResolvedValueOnce(mexReply({ [root]: reply }))

		const answer = await run()

		if (result !== undefined) {
			expect(answer).toBe(result)
		}

		expect(sentRequest()).toEqual({ id: mexData.operations[operation]!.id, variables })
		expect(mexData.operations[operation]!.roots).toEqual([root])
	})

	it('reads the number of subscribers from the metadata', async () => {
		query.mockResolvedValueOnce(
			mexReply({ xwa2_newsletter: { id: CHANNEL, thread_metadata: { subscribers_count: '42' } } })
		)

		await expect(sock.newsletterSubscribers(CHANNEL)).resolves.toEqual({ subscribers: 42 })
		expect(sentRequest().variables.input).toEqual({ key: CHANNEL, type: 'JID' })
	})

	it('rejects when the channel or its count is missing', async () => {
		query.mockResolvedValueOnce(mexReply({ xwa2_newsletter: null }))
		await expect(sock.newsletterSubscribers(CHANNEL)).rejects.toThrow('the response has no count')

		query.mockResolvedValueOnce(mexReply({ xwa2_newsletter: { id: CHANNEL, thread_metadata: null } }))
		await expect(sock.newsletterSubscribers(CHANNEL)).rejects.toThrow('the response has no count')

		query.mockResolvedValueOnce(
			mexReply({ xwa2_newsletter: { id: CHANNEL, thread_metadata: { subscribers_count: 'unknown' } } })
		)
		await expect(sock.newsletterSubscribers(CHANNEL)).rejects.toThrow('the response has no count')
	})
})
