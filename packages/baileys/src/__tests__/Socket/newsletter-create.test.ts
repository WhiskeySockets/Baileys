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

// Reply shape of WAWebMexCreateNewsletterJobMutation for a channel created without a picture
const createdWithoutPicture = {
	id: '120363000000000000@newsletter',
	state: { type: 'ACTIVE' },
	thread_metadata: {
		creation_time: '1700000000',
		description: { id: '1', text: 'Test Description', update_time: '1700000000' },
		handle: null,
		invite: 'AbCdEf',
		name: { id: '2', text: 'Test Channel', update_time: '1700000000' },
		picture: null,
		preview: null,
		subscribers_count: '0',
		verification: 'UNVERIFIED'
	},
	viewer_metadata: { settings: [], role: 'OWNER' }
}

describe('newsletterCreate', () => {
	const sock = makeNewsletterSocket({} as SocketConfig)

	beforeEach(() => query.mockReset())

	it('returns the metadata of a channel created without a picture', async () => {
		query.mockResolvedValueOnce(mexReply({ xwa2_newsletter_create: createdWithoutPicture }))

		const meta = await sock.newsletterCreate('Test Channel', 'Test Description')

		expect(meta).toMatchObject({
			id: '120363000000000000@newsletter',
			name: 'Test Channel',
			description: 'Test Description',
			invite: 'AbCdEf',
			creation_time: 1700000000,
			subscribers: 0,
			verification: 'UNVERIFIED'
		})
		expect(meta.picture).toBeUndefined()
	})

	it('returns the metadata of a channel created without a description', async () => {
		query.mockResolvedValueOnce(
			mexReply({
				xwa2_newsletter_create: {
					...createdWithoutPicture,
					thread_metadata: { ...createdWithoutPicture.thread_metadata, description: null }
				}
			})
		)

		const meta = await sock.newsletterCreate('Test Channel')

		expect(meta.id).toBe('120363000000000000@newsletter')
		expect(meta.description).toBeUndefined()
	})

	it('throws a Boom instead of a TypeError when the create returns null', async () => {
		query.mockResolvedValueOnce(mexReply({ xwa2_newsletter_create: null }))

		await expect(sock.newsletterCreate('Test Channel')).rejects.toMatchObject({
			isBoom: true,
			message: expect.stringContaining('Failed to create newsletter')
		})
	})
})
