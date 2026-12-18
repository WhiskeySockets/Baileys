import { jest } from '@jest/globals'
import type { SocketConfig } from '../../Types'
import { QueryIds, XWAPaths } from '../../Types'
import type { BinaryNode } from '../../WABinary'
import { getBinaryNodeChild } from '../../WABinary'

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

describe('newsletterSubscribed', () => {
	const sock = makeNewsletterSocket({} as SocketConfig)

	beforeEach(() => query.mockReset())

	it('sends the subscribed query with empty variables and returns the response as-is', async () => {
		const subscribed = [{ id: '120363000000000000@newsletter' }, { id: '120363000000000001@newsletter' }]
		query.mockResolvedValueOnce(mexReply({ xwa2_newsletter_subscribed: subscribed }))

		await expect(sock.newsletterSubscribed()).resolves.toEqual(subscribed)

		expect(query).toHaveBeenCalledTimes(1)
		const iq = query.mock.calls[0]![0]
		expect(iq.attrs).toMatchObject({ type: 'get', xmlns: 'w:mex' })
		const queryNode = getBinaryNodeChild(iq, 'query')!
		expect(queryNode.attrs.query_id).toBe(QueryIds.SUBSCRIBED)
		expect(JSON.parse(Buffer.from(queryNode.content as Uint8Array).toString())).toEqual({ variables: {} })
	})

	it('exposes the subscribed path and query id in the Mex enums', () => {
		expect(XWAPaths.xwa2_newsletter_subscribed).toBe('xwa2_newsletter_subscribed')
		expect(QueryIds.SUBSCRIBED).toBe('6388546374527196')
	})
})
