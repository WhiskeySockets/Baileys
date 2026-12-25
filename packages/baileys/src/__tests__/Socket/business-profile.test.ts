import { jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import { promises as fs } from 'node:fs'
import type { WAMediaUploadFunction } from '../../Types'
import type { BinaryNode } from '../../WABinary'

const query = jest.fn<(node: BinaryNode) => Promise<BinaryNode>>()
const waUploadToServer = jest.fn<WAMediaUploadFunction>()

jest.unstable_mockModule('../../Socket/messages-recv', () => ({
	makeMessagesRecvSocket: () => ({
		authState: { creds: { me: { id: '5511888888888:3@s.whatsapp.net', lid: '147261644390421:3@lid' } } },
		ev: new EventEmitter(),
		ws: new EventEmitter(),
		query,
		generateMessageTag: () => 'tag-1',
		waUploadToServer
	})
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeBusinessSocket } = await import('../../Socket/business')

describe('business cover photo', () => {
	const sock = makeBusinessSocket(DEFAULT_CONNECTION_CONFIG)

	afterEach(() => {
		query.mockReset()
		waUploadToServer.mockReset()
	})

	it('updateCoverPhoto sends cover_photo update IQ and removes the temp file', async () => {
		let capturedPath = ''
		waUploadToServer.mockImplementation(async filePath => {
			capturedPath = filePath
			await fs.access(filePath)
			return { mediaUrl: '', directPath: '', fbid: 987654321, meta_hmac: 'hmac-1', ts: 1700000000 }
		})
		query.mockResolvedValue({ tag: 'iq', attrs: { type: 'result' } })

		const id = await sock.updateCoverPhoto(Buffer.from('fake-jpeg-bytes'))

		expect(id).toBe(987654321)
		expect(query).toHaveBeenCalledWith({
			tag: 'iq',
			attrs: { to: '@s.whatsapp.net', type: 'set', xmlns: 'w:biz' },
			content: [
				{
					tag: 'business_profile',
					attrs: { v: '3', mutation_type: 'delta' },
					content: [
						{
							tag: 'cover_photo',
							attrs: { id: '987654321', op: 'update', token: 'hmac-1', ts: '1700000000' }
						}
					]
				}
			]
		})
		await expect(fs.access(capturedPath)).rejects.toThrow()
	})

	it('updateCoverPhoto removes the temp file when upload fails', async () => {
		let capturedPath = ''
		waUploadToServer.mockImplementation(async filePath => {
			capturedPath = filePath
			throw new Error('upload boom')
		})

		await expect(sock.updateCoverPhoto(Buffer.from('fake-jpeg-bytes'))).rejects.toThrow('upload boom')
		expect(capturedPath).not.toBe('')
		await expect(fs.access(capturedPath)).rejects.toThrow()
	})

	it('updateCoverPhoto throws when upload response omits fbid, meta_hmac or ts', async () => {
		waUploadToServer.mockResolvedValue({ mediaUrl: '', directPath: '', fbid: 987654321 })

		await expect(sock.updateCoverPhoto(Buffer.from('fake-jpeg-bytes'))).rejects.toMatchObject({
			output: { statusCode: 500 }
		})
		expect(query).not.toHaveBeenCalled()
	})

	it('removeCoverPhoto sends cover_photo delete IQ', async () => {
		query.mockResolvedValue({ tag: 'iq', attrs: { type: 'result' } })

		await sock.removeCoverPhoto('987654321')

		expect(query).toHaveBeenCalledWith({
			tag: 'iq',
			attrs: { to: '@s.whatsapp.net', type: 'set', xmlns: 'w:biz' },
			content: [
				{
					tag: 'business_profile',
					attrs: { v: '3', mutation_type: 'delta' },
					content: [{ tag: 'cover_photo', attrs: { op: 'delete', id: '987654321' } }]
				}
			]
		})
	})
})

describe('updateBussinesProfile', () => {
	const sock = makeBusinessSocket(DEFAULT_CONNECTION_CONFIG)

	afterEach(() => {
		query.mockReset()
	})

	it('sends an empty website node when websites is empty to clear websites like WA Web', async () => {
		query.mockResolvedValue({ tag: 'iq', attrs: { type: 'result' } })

		await sock.updateBussinesProfile({ websites: [] })

		expect(query).toHaveBeenCalledWith({
			tag: 'iq',
			attrs: { to: '@s.whatsapp.net', type: 'set', xmlns: 'w:biz' },
			content: [
				{
					tag: 'business_profile',
					attrs: { v: '3', mutation_type: 'delta' },
					content: [{ tag: 'website', attrs: {} }]
				}
			]
		})
	})

	it('encodes category IDs, location, hours note, price tier and service areas', async () => {
		query.mockResolvedValue({ tag: 'iq', attrs: { type: 'result' } })
		await sock.updateBusinessProfile({
			categories: ['a', 'b'],
			latitude: 0,
			longitude: -5,
			hours: { note: 'Summer', timezone: 'UTC', days: [] },
			priceTier: { id: '2', symbol: '$$', description: 'Moderate' },
			serviceAreas: [{ areaDescription: 'Local', radius: 300, latitude: 1, longitude: 2 }]
		})
		expect(query).toHaveBeenCalledWith({
			tag: 'iq',
			attrs: { to: '@s.whatsapp.net', type: 'set', xmlns: 'w:biz' },
			content: [
				{
					tag: 'business_profile',
					attrs: { v: '3', mutation_type: 'delta' },
					content: [
						{ tag: 'latitude', attrs: {}, content: '0' },
						{ tag: 'longitude', attrs: {}, content: '-5' },
						{
							tag: 'categories',
							attrs: {},
							content: [
								{ tag: 'category', attrs: { id: 'a' } },
								{ tag: 'category', attrs: { id: 'b' } }
							]
						},
						{
							tag: 'business_hours',
							attrs: { timezone: 'UTC' },
							content: [{ tag: 'business_hours_note', attrs: {}, content: 'Summer' }]
						},
						{ tag: 'price_tier', attrs: { id: '2', symbol: '$$' }, content: 'Moderate' },
						{
							tag: 'service_areas',
							attrs: {},
							content: [
								{
									tag: 'service_area',
									attrs: {},
									content: [
										{ tag: 'area_description', attrs: {}, content: 'Local' },
										{ tag: 'area_radius_meters', attrs: {}, content: '300' },
										{
											tag: 'area_center',
											attrs: {},
											content: [
												{ tag: 'latitude', attrs: {}, content: '1' },
												{ tag: 'longitude', attrs: {}, content: '2' }
											]
										}
									]
								}
							]
						}
					]
				}
			]
		})
	})

	it('distinguishes omitted fields from explicit clears and rejects invalid coordinates', async () => {
		await expect(sock.updateBusinessProfile({ latitude: 91 })).rejects.toMatchObject({ output: { statusCode: 400 } })
		expect(query).not.toHaveBeenCalled()
		await sock.updateBussinesProfile({ categories: [], serviceAreas: [], priceTier: null })
		expect(query.mock.calls[0]?.[0].content).toEqual([
			{
				tag: 'business_profile',
				attrs: { v: '3', mutation_type: 'delta' },
				content: [
					{ tag: 'categories', attrs: {}, content: [] },
					{ tag: 'price_tier', attrs: { id: '0', symbol: '' }, content: '' },
					{ tag: 'service_areas', attrs: {}, content: [] }
				]
			}
		])
	})

	it('encodes profile fields, multiple websites and business hours', async () => {
		query.mockResolvedValue({ tag: 'iq', attrs: { type: 'result' } })

		await sock.updateBussinesProfile({
			address: '1 Main St',
			email: 'hi@bakery.test',
			description: 'Fresh bread',
			websites: ['https://bakery.test', 'https://shop.bakery.test'],
			hours: {
				timezone: 'Europe/Lisbon',
				days: [
					{ day: 'mon', mode: 'specific_hours', openTimeInMinutes: '480', closeTimeInMinutes: '1080' },
					{ day: 'sat', mode: 'open_24h' },
					{ day: 'sun', mode: 'appointment_only' }
				]
			}
		})

		expect(query).toHaveBeenCalledWith({
			tag: 'iq',
			attrs: { to: '@s.whatsapp.net', type: 'set', xmlns: 'w:biz' },
			content: [
				{
					tag: 'business_profile',
					attrs: { v: '3', mutation_type: 'delta' },
					content: [
						{ tag: 'address', attrs: {}, content: '1 Main St' },
						{ tag: 'email', attrs: {}, content: 'hi@bakery.test' },
						{ tag: 'description', attrs: {}, content: 'Fresh bread' },
						{ tag: 'website', attrs: {}, content: 'https://bakery.test' },
						{ tag: 'website', attrs: {}, content: 'https://shop.bakery.test' },
						{
							tag: 'business_hours',
							attrs: { timezone: 'Europe/Lisbon' },
							content: [
								{
									tag: 'business_hours_config',
									attrs: { day_of_week: 'mon', mode: 'specific_hours', open_time: '480', close_time: '1080' }
								},
								{ tag: 'business_hours_config', attrs: { day_of_week: 'sat', mode: 'open_24h' } },
								{ tag: 'business_hours_config', attrs: { day_of_week: 'sun', mode: 'appointment_only' } }
							]
						}
					]
				}
			]
		})
	})
})
