import { jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import { operations } from 'protococktail/mex'
import type { BinaryNode } from '../../WABinary'

const query = jest.fn<(node: BinaryNode) => Promise<BinaryNode>>()
const ME_LID = '147261644390421@lid'
const OTHER = '5511999999999@s.whatsapp.net'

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
const { getBinaryNodeChild } = await import('../../WABinary')

const mexResult = (data: unknown): BinaryNode => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{ tag: 'result', attrs: {}, content: Buffer.from(JSON.stringify({ data })) }]
})

const sentQuery = (call: number) => {
	const iq = query.mock.calls[call]![0]
	const q = getBinaryNodeChild(iq, 'query')!
	return { iq, queryId: q.attrs.query_id, body: JSON.parse(Buffer.from(q.content as Uint8Array).toString()) }
}

const product = {
	id: '7000000000000001',
	retailer_id: 'SKU-01',
	is_hidden: false,
	name: 'Product Title',
	description: 'Description',
	url: null,
	currency: 'INR',
	price: '10000',
	status_info: { status: 'APPROVED', can_appeal: false },
	media: { images: [{ id: '1', original_image_url: 'https://o', request_image_url: 'https://r' }] }
}

describe('business catalog over MEX', () => {
	const sock = makeBusinessSocket(DEFAULT_CONNECTION_CONFIG)

	afterEach(() => query.mockReset())

	it('uses the query ids WA Web ships', () => {
		expect(QueryIds.CATALOG).toBe(operations.WAWebQueryCatalogQuery!.id)
		expect(QueryIds.CATALOG_COLLECTIONS).toBe(operations.WAWebQueryProductCollectionsQuery!.id)
	})

	it('getCatalog sends WAWebQueryCatalogQuery instead of the w:biz:catalog IQ', async () => {
		query.mockResolvedValue(
			mexResult({
				xwa_product_catalog_get_product_catalog: {
					__typename: 'XWAProductCatalogGetResponseSuccess',
					product_catalog: { products: [product], paging: { before: '', after: 'cursor-2' } }
				}
			})
		)

		const result = await sock.getCatalog({ jid: OTHER, limit: 50, cursor: 'cursor-1' })

		const { iq, queryId, body } = sentQuery(0)
		expect(iq.attrs).toMatchObject({ type: 'get', xmlns: 'w:mex' })
		expect(queryId).toBe(QueryIds.CATALOG)
		expect(body).toEqual({
			variables: {
				request: {
					product_catalog: {
						jid: OTHER,
						allow_shop_source: 'ALLOWSHOPSOURCE_TRUE',
						width: '100',
						height: '100',
						limit: '50',
						after: 'cursor-1'
					}
				}
			}
		})
		expect(result).toEqual({
			products: [
				{
					id: '7000000000000001',
					imageUrls: { requested: 'https://r', original: 'https://o' },
					reviewStatus: { whatsapp: 'APPROVED' },
					availability: 'in stock',
					name: 'Product Title',
					retailerId: 'SKU-01',
					url: undefined,
					description: 'Description',
					price: 10000,
					currency: 'INR',
					isHidden: false
				}
			],
			nextPageCursor: 'cursor-2'
		})
	})

	it('getCatalog defaults to the own LID and handles an empty catalog', async () => {
		query.mockResolvedValue(mexResult({ xwa_product_catalog_get_product_catalog: { product_catalog: null } }))

		await expect(sock.getCatalog({})).resolves.toEqual({ products: [], nextPageCursor: undefined })
		const { body } = sentQuery(0)
		expect(body.variables.request.product_catalog.jid).toBe(ME_LID)
		expect(body.variables.request.product_catalog.limit).toBe('10')
		expect(body.variables.request.product_catalog).not.toHaveProperty('after')
	})

	it('getCatalog surfaces GraphQL errors instead of timing out', async () => {
		query.mockResolvedValue({
			tag: 'iq',
			attrs: { type: 'result' },
			content: [
				{
					tag: 'result',
					attrs: {},
					content: Buffer.from(
						JSON.stringify({ errors: [{ message: 'catalog not found', extensions: { error_code: 404 } }] })
					)
				}
			]
		})

		await expect(sock.getCatalog({ jid: OTHER })).rejects.toMatchObject({
			message: 'GraphQL server error: catalog not found',
			output: { statusCode: 404 }
		})
	})

	it('getCollections sends WAWebQueryProductCollectionsQuery', async () => {
		query.mockResolvedValue(
			mexResult({
				xwa_product_catalog_get_collections: {
					collections: [
						{ id: 'c1', name: 'Shoes', status_info: { status: 'APPROVED', can_appeal: true }, products: [product] }
					]
				}
			})
		)

		const result = await sock.getCollections(OTHER, 20)

		const { queryId, body } = sentQuery(0)
		expect(queryId).toBe(QueryIds.CATALOG_COLLECTIONS)
		expect(body).toEqual({
			variables: {
				request: {
					collections: { biz_jid: OTHER, collection_limit: '20', item_limit: '20', width: '100', height: '100' }
				}
			}
		})
		expect(result.collections).toHaveLength(1)
		expect(result.collections[0]).toMatchObject({
			id: 'c1',
			name: 'Shoes',
			status: { status: 'APPROVED', canAppeal: true },
			products: [{ id: '7000000000000001', price: 10000 }]
		})
	})
})
