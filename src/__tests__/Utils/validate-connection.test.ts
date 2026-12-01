import { jest } from '@jest/globals'
import { Agent } from 'https'
import P from 'pino'
import { DEFAULT_CONNECTION_CONFIG } from '../../Defaults'
import type { WAVersion } from '../../Types'
import { generateLoginNode, resolveConnectionVersion } from '../../Utils/validate-connection'

const LIVE_REVISION = 1056616254

const swJs = (revision: number) => `self.__swData=JSON.parse(/*BTDS*/"{\\"client_revision\\":${revision}}");`

describe('resolveConnectionVersion', () => {
	const logger = P({ level: 'silent' })
	let fetchSpy: jest.SpiedFunction<typeof fetch>

	beforeEach(() => {
		fetchSpy = jest.spyOn(globalThis, 'fetch')
	})

	afterEach(() => {
		fetchSpy.mockRestore()
	})

	it('announces the live web.whatsapp.com revision when the socket is left on the bundled default', async () => {
		fetchSpy.mockResolvedValue(new Response(swJs(LIVE_REVISION)))

		const version = await resolveConnectionVersion({ ...DEFAULT_CONNECTION_CONFIG, logger })

		expect(version).toEqual([2, 3000, LIVE_REVISION])
		expect(String(fetchSpy.mock.calls[0]?.[0])).toBe('https://web.whatsapp.com/sw.js')
		expect(fetchSpy.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal)

		const node = generateLoginNode('1234567890:1@s.whatsapp.net', { ...DEFAULT_CONNECTION_CONFIG, version })
		expect(node.userAgent?.appVersion).toMatchObject({ primary: 2, secondary: 3000, tertiary: LIVE_REVISION })
	})

	it('keeps the bundled version when the request fails', async () => {
		fetchSpy.mockRejectedValue(new TypeError('fetch failed'))

		const version = await resolveConnectionVersion({ ...DEFAULT_CONNECTION_CONFIG, logger })

		expect(version).toBe(DEFAULT_CONNECTION_CONFIG.version)
	})

	it('keeps the bundled version when sw.js has no client revision', async () => {
		fetchSpy.mockResolvedValue(new Response('self.__swData={}'))

		const version = await resolveConnectionVersion({ ...DEFAULT_CONNECTION_CONFIG, logger })

		expect(version).toBe(DEFAULT_CONNECTION_CONFIG.version)
	})

	it('keeps the bundled version when web.whatsapp.com answers with an error status', async () => {
		fetchSpy.mockResolvedValue(new Response('', { status: 503 }))

		const version = await resolveConnectionVersion({ ...DEFAULT_CONNECTION_CONFIG, logger })

		expect(version).toBe(DEFAULT_CONNECTION_CONFIG.version)
	})

	it('uses an explicit version as given without fetching', async () => {
		const explicit: WAVersion = [2, 3000, 1]

		const version = await resolveConnectionVersion({ ...DEFAULT_CONNECTION_CONFIG, logger, version: explicit })

		expect(version).toBe(explicit)
		expect(fetchSpy).not.toHaveBeenCalled()
	})

	it('does not fetch outside a configured proxy agent', async () => {
		const version = await resolveConnectionVersion({ ...DEFAULT_CONNECTION_CONFIG, logger, agent: new Agent() })

		expect(version).toBe(DEFAULT_CONNECTION_CONFIG.version)
		expect(fetchSpy).not.toHaveBeenCalled()
	})
})
