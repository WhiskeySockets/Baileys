import { jest } from '@jest/globals'
import type { SocketConfig } from '../../Types'
import { type BinaryNode, S_WHATSAPP_NET } from '../../WABinary'

const query = jest.fn<(node: BinaryNode) => Promise<BinaryNode>>()

jest.unstable_mockModule('../../Socket/groups', () => ({
	makeGroupsSocket: () => ({ query, generateMessageTag: () => 'tag-1' })
}))

const { makeNewsletterSocket } = await import('../../Socket/newsletter')

const mexReply = (reply: unknown): BinaryNode => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{ tag: 'result', attrs: {}, content: Buffer.from(JSON.stringify(reply)) }]
})

describe('newsletterAdminCapabilities', () => {
	const sock = makeNewsletterSocket({} as SocketConfig)

	beforeEach(() => query.mockReset())

	it('asks once for all channels and keeps names it does not know', async () => {
		query.mockResolvedValueOnce(
			mexReply({
				data: {
					xwa2_newsletters_admin_capabilities: [
						{ id: '120363000000000001@newsletter', capabilities: ['SEND_POLLS', 'SOMETHING_NEW'] },
						{ id: '120363000000000002@newsletter', capabilities: [] },
						{ id: '120363000000000003@newsletter', capabilities: null },
						null
					]
				}
			})
		)

		await expect(sock.newsletterAdminCapabilities()).resolves.toEqual({
			'120363000000000001@newsletter': ['SEND_POLLS', 'SOMETHING_NEW'],
			'120363000000000002@newsletter': [],
			'120363000000000003@newsletter': []
		})
		expect(query).toHaveBeenCalledTimes(1)
		expect(query).toHaveBeenCalledWith({
			tag: 'iq',
			attrs: { id: 'tag-1', type: 'get', to: S_WHATSAPP_NET, xmlns: 'w:mex' },
			content: [
				{
					tag: 'query',
					attrs: { query_id: '29854140540934001' },
					content: Buffer.from('{"variables":{}}')
				}
			]
		})
	})

	it('returns an empty object when WhatsApp answers with null', async () => {
		query.mockResolvedValueOnce(mexReply({ data: { xwa2_newsletters_admin_capabilities: null } }))

		await expect(sock.newsletterAdminCapabilities()).resolves.toEqual({})
	})

	it("throws WhatsApp's error", async () => {
		query.mockResolvedValueOnce(
			mexReply({ data: null, errors: [{ message: 'Too many requests', extensions: { error_code: 429 } }] })
		)

		await expect(sock.newsletterAdminCapabilities()).rejects.toMatchObject({ output: { statusCode: 429 } })
	})
})
