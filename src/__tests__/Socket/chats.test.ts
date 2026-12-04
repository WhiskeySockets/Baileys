import { jest } from '@jest/globals'
import EventEmitter from 'events'
import P from 'pino'
import { DEFAULT_CONNECTION_CONFIG } from '../../Defaults'
import type { BinaryNode } from '../../WABinary'

const mockQuery = jest.fn<(...args: unknown[]) => Promise<BinaryNode | undefined>>()
const mockOnUnexpectedError = jest.fn()
const mockSendNode = jest.fn(async () => {})
const mockRegisterSocketEndHandler = jest.fn()

jest.unstable_mockModule('../../Socket/socket.js', () => ({
	makeSocket: () => {
		const ev = Object.assign(new EventEmitter(), {
			buffer: () => {},
			flush: () => {},
			createBufferedFunction: <T extends (...args: never[]) => unknown>(fn: T) => fn
		})

		return {
			ev,
			ws: new EventEmitter(),
			authState: {
				creds: { me: { id: '1234567890@s.whatsapp.net', name: 'Test' } },
				keys: {}
			},
			generateMessageTag: () => 'tag-1',
			sendNode: mockSendNode,
			query: mockQuery,
			signalRepository: {
				lidMapping: {
					getLIDForPN: jest.fn()
				}
			},
			onUnexpectedError: mockOnUnexpectedError,
			sendUnifiedSession: jest.fn(async () => {}),
			registerSocketEndHandler: mockRegisterSocketEndHandler
		}
	}
}))

const { buildProfilePictureQueryContent, extractPrivacySettings, makeChatsSocket } = await import('../../Socket/chats')

describe('buildProfilePictureQueryContent', () => {
	it('builds a profile picture query without tctoken content', () => {
		expect(buildProfilePictureQueryContent('preview')).toEqual([
			{
				tag: 'picture',
				attrs: { type: 'preview', query: 'url' }
			}
		])
	})

	it('nests tctoken under the picture node', () => {
		const tcToken: BinaryNode = {
			tag: 'tctoken',
			attrs: { t: '1770000000' },
			content: Buffer.from([4, 1, 33])
		}

		expect(buildProfilePictureQueryContent('image', [tcToken])).toEqual([
			{
				tag: 'picture',
				attrs: { type: 'image', query: 'url' },
				content: [tcToken]
			}
		])
	})
})

describe('extractPrivacySettings', () => {
	it('returns undefined when query result is undefined (timed out)', () => {
		expect(extractPrivacySettings(undefined)).toBeUndefined()
	})

	it('returns undefined when iq result has no content or privacy node', () => {
		expect(extractPrivacySettings({ tag: 'iq', attrs: { type: 'result' } })).toBeUndefined()
		expect(extractPrivacySettings({ tag: 'iq', attrs: { type: 'result' }, content: [] })).toBeUndefined()
		expect(
			extractPrivacySettings({
				tag: 'iq',
				attrs: { type: 'result' },
				content: [{ tag: 'other', attrs: {} }]
			})
		).toBeUndefined()
	})

	it('extracts category settings from a <privacy> child node', () => {
		const result: BinaryNode = {
			tag: 'iq',
			attrs: { type: 'result' },
			content: [
				{
					tag: 'privacy',
					attrs: {},
					content: [
						{ tag: 'category', attrs: { name: 'readreceipts', value: 'all' } },
						{ tag: 'category', attrs: { name: 'last', value: 'contacts' } }
					]
				}
			]
		}

		expect(extractPrivacySettings(result)).toEqual({
			readreceipts: 'all',
			last: 'contacts'
		})
	})
})

describe('fetchPrivacySettings', () => {
	const logger = P({ level: 'silent' })

	beforeEach(() => {
		jest.clearAllMocks()
	})

	it('returns empty object without throwing or poisoning cache when query times out (returns undefined)', async () => {
		mockQuery.mockResolvedValueOnce(undefined).mockResolvedValueOnce({
			tag: 'iq',
			attrs: { type: 'result' },
			content: [
				{
					tag: 'privacy',
					attrs: {},
					content: [{ tag: 'category', attrs: { name: 'readreceipts', value: 'all' } }]
				}
			]
		})

		const sock = makeChatsSocket({
			...DEFAULT_CONNECTION_CONFIG,
			logger,
			fireInitQueries: false
		})

		await expect(sock.fetchPrivacySettings()).resolves.toEqual({})
		await expect(sock.fetchPrivacySettings()).resolves.toEqual({ readreceipts: 'all' })
		expect(mockQuery).toHaveBeenCalledTimes(2)
	})

	it('preserves cached privacy settings when forced refresh times out', async () => {
		mockQuery
			.mockResolvedValueOnce({
				tag: 'iq',
				attrs: { type: 'result' },
				content: [
					{
						tag: 'privacy',
						attrs: {},
						content: [{ tag: 'category', attrs: { name: 'readreceipts', value: 'none' } }]
					}
				]
			})
			.mockResolvedValueOnce(undefined)

		const sock = makeChatsSocket({
			...DEFAULT_CONNECTION_CONFIG,
			logger,
			fireInitQueries: false
		})

		await expect(sock.fetchPrivacySettings()).resolves.toEqual({ readreceipts: 'none' })
		await expect(sock.fetchPrivacySettings(true)).resolves.toEqual({ readreceipts: 'none' })
	})

	it('does not trigger onUnexpectedError in executeInitQueries when queries time out', async () => {
		mockQuery.mockResolvedValue(undefined)

		const sock = makeChatsSocket({
			...DEFAULT_CONNECTION_CONFIG,
			logger,
			fireInitQueries: true
		})

		sock.ev.emit('connection.update', { connection: 'open' })
		await new Promise(resolve => setTimeout(resolve, 20))

		expect(mockOnUnexpectedError).not.toHaveBeenCalled()
	})
})
