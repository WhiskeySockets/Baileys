import { jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import P from 'pino'
import { makeEventBuffer } from '../../Utils/event-buffer'
import type { URLGenerationOptions } from '../../Utils/link-preview'
import type { BinaryNode } from '../../WABinary'

const group = '33333@g.us'
const getUrlInfo = jest.fn<(text: string, opts: URLGenerationOptions) => Promise<undefined>>()
const registerSocketEndHandler = jest.fn<(handler: () => void) => void>()

const linkPreview = await import('../../Utils/link-preview')
jest.unstable_mockModule('../../Utils/link-preview', () => ({ ...linkPreview, getUrlInfo }))
jest.unstable_mockModule('../../Socket/newsletter', () => ({
	makeNewsletterSocket: () => ({
		authState: {
			creds: { me: { id: '11111:1@s.whatsapp.net' } },
			keys: { get: async () => ({}), set: async () => {} }
		},
		groupMetadata: async () => ({ addressingMode: 'pn', participants: [] }),
		signalRepository: {
			lidMapping: { getLIDForPN: async () => null },
			validateSession: async () => ({ exists: true }),
			encryptMessage: async ({ data }: { data: Uint8Array }) => ({ type: 'msg', ciphertext: data }),
			encryptGroupMessage: async ({ data }: { data: Uint8Array }) => ({ ciphertext: data })
		},
		serverProps: {},
		ev: makeEventBuffer(P({ level: 'silent' })),
		ws: new EventEmitter(),
		messageMutex: { mutex: async <T>(_: string, fn: () => Promise<T>) => fn() },
		upsertMessage: jest.fn(),
		learnUsernames: jest.fn(),
		onUnexpectedError: jest.fn(),
		registerSocketEndHandler,
		registerConnectionEndHandler: jest.fn(),
		sendNode: async (_: BinaryNode) => {},
		messageSecretStore: { remember: jest.fn(), get: async () => undefined, forget: jest.fn() }
	})
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeMessagesRecvSocket } = await import('../../Socket/messages-recv')

const headers = { Authorization: 'Bearer secret', Cookie: 'sid=1', 'X-Api-Key': 'k', 'User-Agent': 'ua' }

describe('the headers of a link preview', () => {
	afterEach(() => {
		for (const [cleanup] of registerSocketEndHandler.mock.calls) cleanup()
		jest.clearAllMocks()
	})

	const headersFor = async (link: string) => {
		const sock = makeMessagesRecvSocket({
			...DEFAULT_CONNECTION_CONFIG,
			options: { headers },
			emitOwnEvents: false,
			logger: P({ level: 'silent' })
		})
		await sock.userDevicesCache.set('11111@s.whatsapp.net', [])
		await sock.sendMessage(group, { text: `see ${link}` })
		expect(getUrlInfo).toHaveBeenCalledTimes(1)
		expect(getUrlInfo.mock.calls[0]![0]).toBe(link)
		return getUrlInfo.mock.calls[0]![1].fetchOpts.headers
	}

	it.each(['http://example.com/a', 'HTTP://example.com/a'])('leaves out private ones for %s', async link => {
		expect(await headersFor(link)).toEqual({ 'user-agent': 'ua' })
	})

	it.each(['https://example.com/a', 'HTTPS://example.com/a'])('keeps all of them for %s', async link => {
		expect(await headersFor(link)).toEqual(headers)
	})
})
