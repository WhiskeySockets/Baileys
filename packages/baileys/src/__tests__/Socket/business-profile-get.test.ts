import { jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import P from 'pino'
import { makeEventBuffer } from '../../Utils/event-buffer'
import type { BinaryNode } from '../../WABinary'

const query = jest.fn<(node: BinaryNode) => Promise<BinaryNode>>()
const registerConnectionEndHandler = jest.fn<(handler: () => void) => void>()
const registerSocketEndHandler = jest.fn<(handler: () => void) => void>()

jest.unstable_mockModule('../../Socket/socket.js', () => ({
	makeSocket: () => ({
		ev: makeEventBuffer(P({ level: 'silent' })),
		ws: new EventEmitter(),
		authState: {
			creds: { me: { id: '11111111111:1@s.whatsapp.net' } },
			keys: { get: async () => ({}), set: async () => {} }
		},
		generateMessageTag: () => 'tag-1',
		sendNode: jest.fn(),
		query,
		signalRepository: {
			lidMapping: { getLIDForPN: async () => null, getPNForLID: async () => null }
		},
		onUnexpectedError: jest.fn(),
		sendUnifiedSession: jest.fn(),
		registerSocketEndHandler,
		registerConnectionEndHandler,
		getMediaHost: () => 'mmg.whatsapp.net'
	})
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeChatsSocket } = await import('../../Socket/chats')

const encodeUtf8 = (value: string) => new TextEncoder().encode(value)

describe('getBusinessProfile', () => {
	let sock: ReturnType<typeof makeChatsSocket>

	beforeEach(() => {
		sock = makeChatsSocket({ ...DEFAULT_CONNECTION_CONFIG, logger: P({ level: 'silent' }) })
	})

	afterEach(() => {
		for (const [cleanup] of registerSocketEndHandler.mock.calls) cleanup()
		jest.resetAllMocks()
	})

	it('returns all website entries and decodes Uint8Array text fields', async () => {
		query.mockResolvedValue({
			tag: 'iq',
			attrs: { type: 'result', from: 's.whatsapp.net' },
			content: [
				{
					tag: 'business_profile',
					attrs: { v: '244' },
					content: [
						{
							tag: 'profile',
							attrs: { jid: '5511999999999@s.whatsapp.net', tag: '12345' },
							content: [
								{ tag: 'latitude', attrs: {}, content: '0' },
								{ tag: 'longitude', attrs: {}, content: '-1' },
								{ tag: 'price_tier', attrs: { id: '2' } },
								{ tag: 'profile_options', attrs: {}, content: [{ tag: 'cart_enabled', attrs: {}, content: 'false' }] },
								{
									tag: 'service_areas',
									attrs: {},
									content: [
										{ tag: 'service_area', attrs: {} },
										{
											tag: 'service_area',
											attrs: {},
											content: [
												{ tag: 'area_radius_meters', attrs: {}, content: '50' },
												{
													tag: 'area_center',
													attrs: {},
													content: [
														{ tag: 'latitude', attrs: {}, content: '0' },
														{ tag: 'longitude', attrs: {}, content: '1' }
													]
												}
											]
										}
									]
								},
								{ tag: 'address', attrs: {}, content: encodeUtf8('1 Main St') },
								{ tag: 'description', attrs: {}, content: encodeUtf8('Fresh bread') },
								{ tag: 'email', attrs: {}, content: encodeUtf8('hi@bakery.test') },
								{ tag: 'website', attrs: {}, content: encodeUtf8('https://bakery.test') },
								{ tag: 'website', attrs: {}, content: encodeUtf8('https://shop.bakery.test') },
								{
									tag: 'categories',
									attrs: {},
									content: [{ tag: 'category', attrs: { id: '1' }, content: encodeUtf8('Bakery') }]
								},
								{
									tag: 'business_hours',
									attrs: { timezone: 'Europe/Lisbon' },
									content: [
										{
											tag: 'business_hours_config',
											attrs: { day_of_week: 'mon', mode: 'specific_hours', open_time: '480', close_time: '1080' }
										}
									]
								}
							]
						}
					]
				}
			]
		})

		const profile = await sock.getBusinessProfile('5511999999999@s.whatsapp.net')

		expect(profile).toEqual({
			wid: '5511999999999@s.whatsapp.net',
			address: '1 Main St',
			description: 'Fresh bread',
			email: 'hi@bakery.test',
			website: ['https://bakery.test', 'https://shop.bakery.test'],
			categories: [{ id: '1', name: 'Bakery' }],
			priceTier: '2',
			latitude: 0,
			longitude: -1,
			cartEnabled: false,
			serviceAreas: [{ areaDescription: '', radius: 50, latitude: 0, longitude: 1 }],
			category: 'Bakery',
			business_hours: {
				timezone: 'Europe/Lisbon',
				business_config: [{ day_of_week: 'mon', mode: 'specific_hours', open_time: '480', close_time: '1080' }]
			}
		})
	})

	it('returns undefined when the profile node is absent', async () => {
		query.mockResolvedValue({
			tag: 'iq',
			attrs: { type: 'result' },
			content: [{ tag: 'business_profile', attrs: {}, content: [] }]
		})

		await expect(sock.getBusinessProfile('5511999999999@s.whatsapp.net')).resolves.toBeUndefined()
	})
})
