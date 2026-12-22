import { jest } from '@jest/globals'
import type { SocketConfig } from '../../Types'
import type { BinaryNode } from '../../WABinary'

const query = jest.fn<(node: BinaryNode) => Promise<BinaryNode>>()

jest.unstable_mockModule('../../Socket/groups', () => ({
	makeGroupsSocket: () => ({
		query,
		generateMessageTag: () => '12345.6789-1',
		authState: { creds: { me: { id: '1234567890@s.whatsapp.net' } } }
	})
}))

const { makeNewsletterSocket } = await import('../../Socket/newsletter')

const channel = '120363000000000000@newsletter'

describe('newsletterReactMessage', () => {
	const sock = makeNewsletterSocket({} as SocketConfig)

	beforeEach(() => query.mockReset())

	it('sends a channel reaction with a message ID rather than an IQ tag', async () => {
		query.mockResolvedValueOnce({ tag: 'ack', attrs: { from: channel, class: 'message', t: '1700000000' } })

		await sock.newsletterReactMessage(channel, '123', '👍')

		expect(query).toHaveBeenCalledTimes(1)
		const stanza = query.mock.calls[0]![0]
		expect(stanza.attrs.id).toMatch(/^3EB0[0-9A-F]{18}$/)
		expect(stanza).toEqual({
			tag: 'message',
			attrs: {
				to: channel,
				type: 'reaction',
				server_id: '123',
				id: stanza.attrs.id
			},
			content: [
				{
					tag: 'reaction',
					attrs: { code: '👍' }
				}
			]
		})
	})

	it.each([undefined, ''])('sends edit="7" and an empty reaction node when revoking (%p)', async reaction => {
		query.mockResolvedValueOnce({ tag: 'ack', attrs: { from: channel, class: 'message', t: '1700000000' } })

		await sock.newsletterReactMessage(channel, '123', reaction)

		const stanza = query.mock.calls[0]![0]
		expect(stanza.attrs.id).toMatch(/^3EB0[0-9A-F]{18}$/)
		expect(stanza).toEqual({
			tag: 'message',
			attrs: {
				to: channel,
				edit: '7',
				type: 'reaction',
				server_id: '123',
				id: stanza.attrs.id
			},
			content: [
				{
					tag: 'reaction',
					attrs: {}
				}
			]
		})
	})

	it('throws a Boom error when the server rejects the reaction with an ack error attribute', async () => {
		query.mockResolvedValueOnce({
			tag: 'ack',
			attrs: { from: channel, class: 'message', error: '479', t: '1700000000' }
		})

		await expect(sock.newsletterReactMessage(channel, '123', '👍')).rejects.toMatchObject({
			isBoom: true,
			output: { statusCode: 479 }
		})
	})
})
