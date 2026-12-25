import { jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import { operations } from 'protococktail/mex'
import type { BinaryNode } from '../../WABinary'

const query = jest.fn<(node: BinaryNode) => Promise<BinaryNode>>()

jest.unstable_mockModule('../../Socket/messages-recv', () => ({
	makeMessagesRecvSocket: () => ({
		authState: { creds: { me: { id: '5511888888888:3@s.whatsapp.net', lid: '147261644390421:3@lid' } } },
		ev: new EventEmitter(),
		ws: new EventEmitter(),
		query,
		generateMessageTag: () => 'tag-1',
		waUploadToServer: async () => ({ mediaUrl: '', directPath: '' })
	})
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { QueryIds } = await import('../../Types')
const { makeBusinessSocket } = await import('../../Socket/business')
const { WHATSAPP_CATALOG_GRAPHQL_ACCESS_TOKEN, WHATSAPP_CATALOG_GRAPHQL_ENDPOINT } =
	await import('../../Socket/business-graphql')

const fetchMock = jest.spyOn(globalThis, 'fetch')

const graphResponse = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

describe('getOrderDetails', () => {
	const sock = makeBusinessSocket(DEFAULT_CONNECTION_CONFIG)

	afterEach(() => {
		query.mockReset()
		fetchMock.mockReset()
	})

	afterAll(() => fetchMock.mockRestore())

	it('uses the query id WA Web ships', () => {
		expect(QueryIds.ORDER_GET).toBe(operations.WAWebBizQueryOrderJobQuery!.id)
	})

	it('uses WAWebBizQueryOrderJobQuery over catalog GraphQL when sellerJid is passed', async () => {
		fetchMock.mockResolvedValue(
			graphResponse({
				data: {
					xwa_checkout_get_order_info: {
						order: {
							creation_time_stamp: '1700000000',
							price_details: { subtotal_amount: 20000, total_amount: 20000, currency: 'INR' },
							products: [
								{
									id: 'p1',
									name: 'Sourdough',
									price: '10000',
									currency: 'INR',
									quantity: 2,
									variant_info: { variant_properties: [{ name: 'Size', value: 'Small' }, { name: 'Color' }] },
									media: { images: [{ id: 'img-1', request_image_url: 'https://img/p1' }] }
								}
							]
						}
					}
				}
			})
		)

		const details = await sock.getOrderDetails('order-1', 'tok-b64', '5511999999999:0@s.whatsapp.net')

		expect(query).not.toHaveBeenCalled()
		expect(fetchMock).toHaveBeenCalledTimes(1)
		const [url, init] = fetchMock.mock.calls[0]!
		expect(url).toBe(WHATSAPP_CATALOG_GRAPHQL_ENDPOINT)
		expect(JSON.parse(init!.body as string)).toEqual({
			access_token: WHATSAPP_CATALOG_GRAPHQL_ACCESS_TOKEN,
			doc_id: QueryIds.ORDER_GET,
			lang: 'en_US',
			variables: {
				request: {
					order: {
						jid: '5511999999999@s.whatsapp.net',
						token: { sensitive_string_value: 'tok-b64' },
						id: 'order-1',
						image_dimensions: { width: 100, height: 100 }
					}
				}
			}
		})
		expect(details).toEqual({
			createdAt: 1700000000,
			price: { total: 20000, subtotal: 20000, currency: 'INR' },
			products: [
				{
					id: 'p1',
					name: 'Sourdough',
					properties: [{ name: 'Size', value: 'Small' }],
					thumbnailId: 'img-1',
					imageUrl: 'https://img/p1',
					price: 10000,
					currency: 'INR',
					quantity: 2
				}
			]
		})
	})

	it('throws 500 when xwa_checkout_get_order_info.order is missing', async () => {
		fetchMock.mockResolvedValue(graphResponse({ data: { xwa_checkout_get_order_info: { order: null } } }))

		await expect(sock.getOrderDetails('order-1', 'tok-b64', '5511999999999@s.whatsapp.net')).rejects.toMatchObject({
			output: { statusCode: 500 }
		})
	})

	it('keeps the legacy fb:thrift_iq smax_id 5 lookup when sellerJid is omitted', async () => {
		query.mockResolvedValue({
			tag: 'iq',
			attrs: { type: 'result' },
			content: [
				{
					tag: 'order',
					attrs: { id: 'order-1' },
					content: [
						{
							tag: 'price',
							attrs: {},
							content: [
								{ tag: 'total', attrs: {}, content: Buffer.from('15000') },
								{ tag: 'currency', attrs: {}, content: Buffer.from('USD') }
							]
						},
						{
							tag: 'product',
							attrs: {},
							content: [
								{ tag: 'id', attrs: {}, content: Buffer.from('p1') },
								{ tag: 'name', attrs: {}, content: Buffer.from('Loaf') },
								{ tag: 'price', attrs: {}, content: Buffer.from('15000') },
								{ tag: 'currency', attrs: {}, content: Buffer.from('USD') },
								{ tag: 'quantity', attrs: {}, content: Buffer.from('1') },
								{ tag: 'image', attrs: {}, content: [{ tag: 'url', attrs: {}, content: Buffer.from('https://img') }] }
							]
						}
					]
				}
			]
		})

		const details = await sock.getOrderDetails('order-1', 'tok-b64')

		expect(fetchMock).not.toHaveBeenCalled()
		expect(query).toHaveBeenCalledTimes(1)
		expect(query.mock.calls[0]![0].attrs).toMatchObject({
			to: '@s.whatsapp.net',
			type: 'get',
			xmlns: 'fb:thrift_iq',
			smax_id: '5'
		})
		expect(details).toEqual({
			price: { total: 15000, currency: 'USD' },
			products: [{ id: 'p1', name: 'Loaf', imageUrl: 'https://img', price: 15000, currency: 'USD', quantity: 1 }]
		})
	})
})
