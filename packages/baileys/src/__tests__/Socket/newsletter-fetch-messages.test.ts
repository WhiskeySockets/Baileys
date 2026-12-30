import { jest } from '@jest/globals'
import type { SocketConfig } from '../../Types'
import { type BinaryNode, S_WHATSAPP_NET } from '../../WABinary'

const query = jest.fn<(node: BinaryNode) => Promise<BinaryNode>>()

jest.unstable_mockModule('../../Socket/groups', () => ({
	makeGroupsSocket: () => ({ query, generateMessageTag: () => 'tag-1' })
}))

const { makeNewsletterSocket } = await import('../../Socket/newsletter')

const channel = '120363000000000000@newsletter'
const reply: BinaryNode = { tag: 'iq', attrs: { type: 'result' } }

const request = (to: string, tag: string, attrs: BinaryNode['attrs']): BinaryNode => ({
	tag: 'iq',
	attrs: { id: 'tag-1', type: 'get', xmlns: 'newsletter', to },
	content: [{ tag, attrs }]
})

describe('newsletterFetchMessages', () => {
	const sock = makeNewsletterSocket({} as SocketConfig)

	beforeEach(() => query.mockReset().mockResolvedValue(reply))

	it.each<[string, (number | undefined)[]]>([
		['no cursor', []],
		['zeros', [0, 0]],
		['undefined values', [undefined, undefined]]
	])('fetches the latest posts with %s', async (_, args) => {
		await expect(sock.newsletterFetchMessages(channel, 20, ...args)).resolves.toBe(reply)

		expect(query).toHaveBeenCalledWith(request(S_WHATSAPP_NET, 'messages', { type: 'jid', jid: channel, count: '20' }))
	})

	it('pages through posts with after and before', async () => {
		await sock.newsletterFetchMessages(channel, 10, undefined, 150)
		await sock.newsletterFetchMessages(channel, 10, undefined, undefined, 120)

		const attrs = { type: 'jid', jid: channel, count: '10' }
		expect(query).toHaveBeenNthCalledWith(1, request(S_WHATSAPP_NET, 'messages', { ...attrs, after: '150' }))
		expect(query).toHaveBeenNthCalledWith(2, request(S_WHATSAPP_NET, 'messages', { ...attrs, before: '120' }))
	})

	it('keeps fetching updates when since comes with a cursor', async () => {
		await sock.newsletterFetchMessages(channel, 20, 0, 100)
		await sock.newsletterFetchMessages(channel, 20, 1700000000, undefined, 100)

		expect(query).toHaveBeenNthCalledWith(
			1,
			request(channel, 'message_updates', { count: '20', since: '0', after: '100' })
		)
		expect(query).toHaveBeenNthCalledWith(
			2,
			request(channel, 'message_updates', { count: '20', since: '1700000000', before: '100' })
		)
	})

	it.each<[string, (number | undefined)[]]>([
		['since without a cursor', [1700000000]],
		['both cursors', [undefined, 100, 200]]
	])('rejects %s', async (_, args) => {
		await expect(sock.newsletterFetchMessages(channel, 20, ...args)).rejects.toMatchObject({
			output: { statusCode: 400 }
		})
		expect(query).not.toHaveBeenCalled()
	})
})
