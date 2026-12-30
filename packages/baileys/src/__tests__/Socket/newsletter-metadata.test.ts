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
	const sentVariables = () => {
		const [child] = query.mock.calls[0]![0].content as BinaryNode[]
		return JSON.parse((child!.content as Buffer).toString()).variables
	}

	it('fills the top-level fields and keeps the raw reply', async () => {
		query.mockResolvedValueOnce(
			mexReply({
				xwa2_newsletter: {
					...rawNewsletterMetadata,
					thread_metadata: {
						...rawNewsletterMetadata.thread_metadata,
						picture: { id: '4', direct_path: '/v/pic.jpg', type: 'IMAGE' }
					},
					viewer_metadata: {
						role: 'SUBSCRIBER',
						settings: [
							{ type: 'MUTE_FOLLOWER_ACTIVITY', value: 'OFF' },
							{ type: 'MUTE_ADMIN_ACTIVITY', value: 'ON' }
						]
					}
				}
			})
		)

		const meta = await sock.newsletterMetadata('jid', '120363000000000000@newsletter')

		expect(meta).toMatchObject({
			name: 'Test Channel',
			description: 'Channel description',
			invite: 'AbCdEf',
			creation_time: 1700000000,
			subscribers: 42,
			verification: 'UNVERIFIED',
			picture: { id: '4', directPath: '/v/pic.jpg' },
			mute_state: 'ON'
		})
		expect(meta?.thread_metadata?.name).toEqual({ id: '2', text: 'Test Channel', update_time: '1700000000' })
		expect(meta?.viewer_metadata?.role).toBe('SUBSCRIBER')
	})

	it('leaves out top-level fields the reply does not have', async () => {
		query.mockResolvedValueOnce(mexReply({ xwa2_newsletter: { id: '1@newsletter', thread_metadata: null } }))

		await expect(sock.newsletterMetadata('jid', '1@newsletter')).resolves.toEqual({
			id: '1@newsletter',
			name: '',
			thread_metadata: null
		})
	})

	it.each([
		'0029VaExampleCode',
		'https://whatsapp.com/channel/0029VaExampleCode',
		'https://www.whatsapp.com/channel/0029VaExampleCode/12?source=test'
	])('looks an invite up from %s', async key => {
		query.mockResolvedValueOnce(mexReply({ xwa2_newsletter: rawNewsletterMetadata }))

		await sock.newsletterMetadata('invite', key)

		expect(sentVariables().input).toEqual({ key: '0029VaExampleCode', type: 'INVITE' })
	})

	it('resolves a long invite code from a binary Argo reply (#3174)', async () => {
		// schema-typed Argo reply for QueryIds.METADATA, same fixture as mex-argo.test.ts
		const argoHex =
			'0440313230333633303030303030303030303030406e6577736c65747465723233310c414354495645a6013137303030303030303054657374204368616e6e656c313730303030303030302f762f707265766965772e6a70674368616e6e656c206465736372697074696f6e3137303030303030303041624364456634320e5052455649455714554e564552494649454406414c4c064f464614535542534352494245524000003a000c0014000218140100020e1c000226140c0304140000060006140003'
		query.mockResolvedValueOnce({
			tag: 'iq',
			attrs: { type: 'result' },
			content: [{ tag: 'result', attrs: { format: 'argo' }, content: Buffer.from(argoHex, 'hex') }]
		})

		const meta = await sock.newsletterMetadata('invite', 'https://whatsapp.com/channel/0029Vb9Sh8BB4hdb2umDP93p')

		expect(sentVariables().input).toEqual({ key: '0029Vb9Sh8BB4hdb2umDP93p', type: 'INVITE' })
		expect(meta?.id).toBe('120363000000000000@newsletter')
	})

	it('unwraps a newsletter nested under its GraphQL field name', async () => {
		query.mockResolvedValueOnce(mexReply({ xwa2_newsletter: { xwa2_newsletter: rawNewsletterMetadata } }))

		const meta = await sock.newsletterMetadata('invite', '0029Vb9Sh8BB4hdb2umDP93p')

		expect(meta?.id).toBe('120363000000000000@newsletter')
		expect(meta?.name).toBe('Test Channel')
	})
})
