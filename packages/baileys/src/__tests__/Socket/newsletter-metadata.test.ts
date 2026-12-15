import { jest } from '@jest/globals'
import type { SocketConfig } from '../../Types'
import type { BinaryNode } from '../../WABinary'

const query = jest.fn<(node: BinaryNode) => Promise<BinaryNode>>()

jest.unstable_mockModule('../../Socket/groups', () => ({
	makeGroupsSocket: () => ({ query, generateMessageTag: () => 'tag-1' })
}))

const { makeNewsletterSocket } = await import('../../Socket/newsletter')

const mexReply = (data: unknown): BinaryNode => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{ tag: 'result', attrs: {}, content: Buffer.from(JSON.stringify({ data })) }]
})

// Raw XWA2Newsletter shape returned by WAWebMexFetchNewsletterJobQuery
const rawNewsletterMetadata = {
	id: '120363000000000000@newsletter',
	state: { type: 'ACTIVE' },
	thread_metadata: {
		creation_time: '1700000000',
		description: { id: '1', text: 'Channel description', update_time: '1700000000' },
		handle: null,
		invite: 'AbCdEf',
		name: { id: '2', text: 'Test Channel', update_time: '1700000000' },
		picture: null,
		preview: { direct_path: '/v/preview.jpg', id: '3', type: 'PREVIEW' },
		settings: { reaction_codes: { value: 'ALL' } },
		subscribers_count: '42',
		verification: 'UNVERIFIED'
	},
	viewer_metadata: null
}

describe('newsletterMetadata', () => {
	const sock = makeNewsletterSocket({} as SocketConfig)

	beforeEach(() => query.mockReset())

	it('exposes typed optional XWA2Newsletter fields returned by the server', async () => {
		query.mockResolvedValueOnce(mexReply({ xwa2_newsletter: rawNewsletterMetadata }))

		const meta = await sock.newsletterMetadata('jid', '120363000000000000@newsletter')

		expect(meta?.id).toBe('120363000000000000@newsletter')
		expect(meta?.state?.type).toBe('ACTIVE')
		expect(meta?.viewer_metadata).toBeNull()
		expect(meta?.thread_metadata?.handle).toBeNull()
		expect(meta?.thread_metadata?.invite).toBe('AbCdEf')
		expect(meta?.thread_metadata?.picture).toBeNull()
		expect(meta?.thread_metadata?.preview).toEqual({ direct_path: '/v/preview.jpg', id: '3', type: 'PREVIEW' })
		expect(meta?.thread_metadata?.subscribers_count).toBe('42')
		expect(meta?.thread_metadata?.verification).toBe('UNVERIFIED')
		expect(meta?.thread_metadata?.settings?.reaction_codes?.value).toBe('ALL')
	})

	it('exposes typed viewer_metadata when present', async () => {
		query.mockResolvedValueOnce(
			mexReply({
				xwa2_newsletter: {
					...rawNewsletterMetadata,
					viewer_metadata: { mute: 'OFF', role: 'SUBSCRIBER' }
				}
			})
		)

		const meta = await sock.newsletterMetadata('invite', 'AbCdEf')

		expect(meta?.viewer_metadata?.mute).toBe('OFF')
		expect(meta?.viewer_metadata?.role).toBe('SUBSCRIBER')
	})
})
