import { jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import { operations } from 'protococktail/mex'
import type { BinaryNode } from '../../WABinary'

const query = jest.fn<(node: BinaryNode) => Promise<BinaryNode>>()
const getPNForLID = jest.fn<(lid: string) => Promise<string | null>>()
const ws = new EventEmitter()
const ME_PN = '5511888888888@s.whatsapp.net'
const ME_LID = '147261644390421@lid'
const OTHER = '5511999999999@s.whatsapp.net'

jest.unstable_mockModule('../../Socket/messages-recv', () => ({
	makeMessagesRecvSocket: () => ({
		authState: { creds: { me: { id: '5511888888888:3@s.whatsapp.net', lid: '147261644390421:3@lid' } } },
		signalRepository: { lidMapping: { getPNForLID } },
		ev: new EventEmitter(),
		ws,
		query,
		generateMessageTag: () => 'tag-1',
		waUploadToServer: async () => ({ mediaUrl: '', directPath: '' })
	})
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { QueryIds } = await import('../../Types')
const { makeBusinessSocket } = await import('../../Socket/business')
const { FACEBOOK_GRAPHQL_ENDPOINT, WHATSAPP_CATALOG_GRAPHQL_ACCESS_TOKEN, WHATSAPP_CATALOG_GRAPHQL_ENDPOINT } =
	await import('../../Socket/business-graphql')
const { parseProductGraphQL } = await import('../../Utils/business')

const fetchMock = jest.spyOn(globalThis, 'fetch')

const nonceNotification = (nonce: string): BinaryNode => ({
	tag: 'notification',
	attrs: { from: 's.whatsapp.net', type: 'business', id: '1', t: '1' },
	content: [{ tag: 'wa_ad_account_nonce', attrs: {}, content: Buffer.from(nonce) }]
})

const tokenResult = (token: string, actor: string): BinaryNode => ({
	tag: 'iq',
	attrs: { type: 'result', from: 's.whatsapp.net' },
	content: [
		{ tag: 'access_token', attrs: {}, content: Buffer.from(token) },
		{ tag: 'business_person', attrs: { id: actor } },
		{ tag: 'token_type', attrs: {}, content: Buffer.from('Strong') }
	]
})

const serveTokens = (...tokens: [token: string, actor: string][]) => {
	let issued = 0
	query.mockImplementation(async node => {
		if (node.attrs.smax_id === '118') {
			const nonce = `nonce-${issued + 1}`
			ws.emit('CB:notification,type:business,wa_ad_account_nonce', nonceNotification(nonce))
			return { tag: 'iq', attrs: { type: 'result' }, content: [{ tag: 'result', attrs: { status: 'Success' } }] }
		}

		if (node.attrs.smax_id === '104') {
			const [token, actor] = tokens[issued++]!
			return tokenResult(token, actor)
		}

		throw new Error(`unexpected query ${JSON.stringify(node.attrs)}`)
	})
}

const graphResponse = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

const sentGraph = (call: number) => {
	const [url, init] = fetchMock.mock.calls[call]!
	return { url, init: init!, body: JSON.parse(init!.body as string) }
}

const product = {
	id: '7000000000000001',
	retailer_id: 'SKU-01',
	is_hidden: 'ISHIDDEN_FALSE',
	name: 'Product Title',
	description: 'Description',
	url: null,
	currency: 'INR',
	price: '10000',
	status_info: { status: 'APPROVED', can_appeal: 'false' },
	media: { images: [{ id: '1', original_image_url: 'https://o', request_image_url: 'https://r' }] }
}

describe('business catalog over GraphQL HTTP', () => {
	let sock: ReturnType<typeof makeBusinessSocket>

	beforeEach(() => {
		ws.removeAllListeners()
		sock = makeBusinessSocket(DEFAULT_CONNECTION_CONFIG)
	})

	afterEach(() => {
		getPNForLID.mockReset()
		query.mockReset()
		fetchMock.mockReset()
	})

	it.each([true, false])('reads product and collection details with the right owner endpoint (own=%s)', async own => {
		if (own) serveTokens(['token', 'actor'])
		const jid = own ? ME_PN : OTHER
		const address = own ? ME_LID : OTHER
		const url = own ? FACEBOOK_GRAPHQL_ENDPOINT : WHATSAPP_CATALOG_GRAPHQL_ENDPOINT
		fetchMock
			.mockResolvedValueOnce(
				graphResponse({
					data: {
						[own ? 'xfb_whatsapp_catalog_product' : 'xwa_product_catalog_get_product']: { product_catalog: { product } }
					}
				})
			)
			.mockResolvedValueOnce(
				graphResponse({
					data: {
						[own ? 'xfb_whatsapp_catalog_collection' : 'xwa_product_catalog_get_single_collection']: {
							collection: { id: 'c', products: [product] },
							paging: { after: 'next' }
						}
					}
				})
			)
		expect(await sock.getCatalogProduct('p', jid)).toEqual(parseProductGraphQL(product))
		expect(await sock.getCollection('c', { jid, cursor: 'page' })).toEqual({
			collection: expect.objectContaining({ id: 'c', products: [parseProductGraphQL(product)] }),
			nextPageCursor: 'next'
		})
		const dimensions = { width: '100', height: '100', variant_thumbnail_width: null, variant_thumbnail_height: null }
		expect(sentGraph(0).url).toBe(url)
		expect(sentGraph(0).body.doc_id).toBe(own ? '24529100180014015' : '28846496438335971')
		expect(sentGraph(0).body.variables).toEqual({
			request: { product: { jid: address, product_id: 'p', fetch_compliance_info: 'false', ...dimensions } }
		})
		expect(sentGraph(1).url).toBe(url)
		expect(sentGraph(1).body.doc_id).toBe(own ? '9547298772047931' : '40688642257401415')
		expect(sentGraph(1).body.variables).toEqual({
			request: { collection: { biz_jid: address, id: 'c', limit: '10', after: 'page', ...dimensions } }
		})
		if (!own) expect(query).not.toHaveBeenCalled()
	})

	it('distinguishes missing products from malformed replies and invalid requests', async () => {
		await expect(sock.getCollection('c', { limit: 0 })).rejects.toMatchObject({ output: { statusCode: 400 } })
		await expect(sock.getCatalogProduct('p', 'chat@g.us')).rejects.toMatchObject({ output: { statusCode: 400 } })
		expect(fetchMock).not.toHaveBeenCalled()
		fetchMock
			.mockResolvedValueOnce(graphResponse({ errors: [{ code: 2498052 }] }))
			.mockResolvedValueOnce(graphResponse({ data: {} }))
			.mockResolvedValueOnce(graphResponse({ data: {} }))
		await expect(sock.getCatalogProduct('p', OTHER)).resolves.toBeUndefined()
		await expect(sock.getCatalogProduct('p', OTHER)).rejects.toMatchObject({ output: { statusCode: 502 } })
		await expect(sock.getCollection('c', { jid: OTHER })).rejects.toMatchObject({ output: { statusCode: 502 } })
	})

	it('refreshes cart items without placing an order or using seller credentials', async () => {
		const cart = {
			price_details: { total_amount: '4500', subtotal_amount: 4500, currency: 'EUR' },
			products: [
				{
					id: 'a',
					price: '5000',
					sale_price: { price: 4500 },
					max_available: 0,
					product_availability: 'OUT_OF_STOCK',
					variant_info: { variant_properties: [{ name: 'Size', value: 'S' }, { name: 'Color' }] }
				}
			]
		}
		fetchMock.mockResolvedValueOnce(graphResponse({ data: { xwa_checkout_refresh_cart: { cart } } }))
		expect(await sock.refreshCart(OTHER, ['a'])).toMatchObject({
			price: { total: '4500', subtotal: '4500', currency: 'EUR' },
			products: [
				{
					id: 'a',
					price: '5000',
					salePrice: { price: '4500' },
					maxAvailable: 0,
					status: 'OUT_OF_STOCK',
					properties: [{ name: 'Size', value: 'S' }]
				}
			]
		})
		expect(sentGraph(0).url).toBe(WHATSAPP_CATALOG_GRAPHQL_ENDPOINT)
		expect(sentGraph(0).body.doc_id).toBe('26249779981350522')
		expect(sentGraph(0).body.variables).toEqual({
			request: {
				cart: {
					jid: OTHER,
					products: [{ id: 'a' }],
					image_dimensions: { width: 100, height: 100 },
					variant_info_fields: 'variant_properties'
				}
			}
		})
		expect(query).not.toHaveBeenCalled()
		fetchMock.mockResolvedValueOnce(
			graphResponse({ data: { xwa_checkout_refresh_cart: { cart: { products: [{}] } } } })
		)
		await expect(sock.refreshCart(OTHER, ['a'])).rejects.toMatchObject({ output: { statusCode: 502 } })
		await expect(sock.refreshCart(OTHER, [])).rejects.toMatchObject({ output: { statusCode: 400 } })
	})

	it('uses the signed-in phone address for the local seller without reading the mapping store', async () => {
		fetchMock.mockResolvedValueOnce(graphResponse({ data: { xwa_checkout_refresh_cart: { cart: { products: [] } } } }))
		await sock.refreshCart(ME_LID, ['a'])
		expect(sentGraph(0).body.variables.request.cart.jid).toBe(ME_PN)
		expect(getPNForLID).not.toHaveBeenCalled()
	})

	it.each([
		['seller:0@s.whatsapp.net', 'seller@s.whatsapp.net'],
		[null, 'shop@lid']
	] as const)('refreshes a cart using the local seller mapping %s without a query', async (pn, expected) => {
		getPNForLID.mockResolvedValueOnce(pn)
		fetchMock.mockResolvedValueOnce(graphResponse({ data: { xwa_checkout_refresh_cart: { cart: { products: [] } } } }))
		await sock.refreshCart('shop:2@lid', ['a'])
		expect(sentGraph(0).body.variables.request.cart.jid).toBe(expected)
		expect(getPNForLID).toHaveBeenCalledWith('shop@lid')
		expect(query).not.toHaveBeenCalled()
	})

	afterAll(() => fetchMock.mockRestore())

	it('uses the query ids WA Web ships', () => {
		expect(QueryIds.CATALOG).toBe(operations.WAWebQueryCatalogQuery!.id)
		expect(QueryIds.CATALOG_COLLECTIONS).toBe(operations.WAWebQueryProductCollectionsQuery!.id)
		expect(QueryIds.CATALOG_FETCH_OWN).toBe(operations.WAWebBizCatalogManagementFetchCatalogQuery!.id)
		expect(QueryIds.CATALOG_COLLECTIONS_FETCH_OWN).toBe(operations.WAWebBizCatalogManagementFetchCollectionsQuery!.id)
	})

	it('getCatalog for another business sends WAWebQueryCatalogQuery to graph.whatsapp.com/graphql/catalog', async () => {
		fetchMock.mockResolvedValue(
			graphResponse({
				data: {
					xwa_product_catalog_get_product_catalog: {
						__typename: 'XWAProductCatalogGetResponseSuccess',
						product_catalog: { products: [product], paging: { before: '', after: 'cursor-2' } }
					}
				}
			})
		)

		const result = await sock.getCatalog({ jid: OTHER, limit: 50, cursor: 'cursor-1' })

		expect(query).not.toHaveBeenCalled()
		expect(fetchMock).toHaveBeenCalledTimes(1)
		const { url, init, body } = sentGraph(0)
		expect(url).toBe(WHATSAPP_CATALOG_GRAPHQL_ENDPOINT)
		expect(init.method).toBe('POST')
		expect(init.headers).not.toHaveProperty('X-WA-Device-ID')
		expect(body).toEqual({
			access_token: WHATSAPP_CATALOG_GRAPHQL_ACCESS_TOKEN,
			doc_id: QueryIds.CATALOG,
			lang: 'en_US',
			variables: {
				request: {
					product_catalog: {
						jid: OTHER,
						allow_shop_source: 'ALLOWSHOPSOURCE_FALSE',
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

	it.each([undefined, ME_PN, ME_LID])(
		'getCatalog for own account (%s) uses WAWebBizCatalogManagementFetchCatalogQuery on Facebook GraphQL',
		async jid => {
			serveTokens(['token-1', 'person-1'])
			fetchMock.mockResolvedValue(
				graphResponse({
					data: {
						xfb_whatsapp_catalog: {
							product_catalog: {
								products: [{ ...product, is_hidden: 'TRUE' }],
								paging: { before: '', after: 'next-1' }
							}
						}
					}
				})
			)

			const result = await sock.getCatalog({ jid, limit: 25 })

			expect(fetchMock).toHaveBeenCalledTimes(1)
			const { url, init, body } = sentGraph(0)
			expect(url).toBe(FACEBOOK_GRAPHQL_ENDPOINT)
			expect(init.headers).toMatchObject({ 'X-WA-Device-ID': '3' })
			expect(body).toEqual({
				access_token: 'token-1',
				doc_id: QueryIds.CATALOG_FETCH_OWN,
				locale: 'en_US',
				variables: {
					request: {
						product_catalog: {
							jid: ME_LID,
							allow_shop_source: false,
							width: '100',
							height: '100',
							limit: '25'
						},
						platform: 'WEB'
					}
				}
			})
			expect(result).toMatchObject({
				nextPageCursor: 'next-1',
				products: [{ id: '7000000000000001', isHidden: true }]
			})
		}
	)

	it('getCatalog handles an empty catalog and refreshes an expired token on own account', async () => {
		serveTokens(['token-old', 'person-1'], ['token-new', 'person-1'])
		fetchMock
			.mockResolvedValueOnce(graphResponse({ errors: [{ code: 190, message: 'expired token' }] }))
			.mockResolvedValueOnce(graphResponse({ data: { xfb_whatsapp_catalog: { product_catalog: null } } }))

		await expect(sock.getCatalog({})).resolves.toEqual({ products: [], nextPageCursor: undefined })
		expect(fetchMock).toHaveBeenCalledTimes(2)
		expect(sentGraph(0).body.access_token).toBe('token-old')
		expect(sentGraph(1).body.access_token).toBe('token-new')
		expect(sentGraph(1).body.variables.request.product_catalog.limit).toBe('10')
		expect(sentGraph(1).body.variables.request.product_catalog).not.toHaveProperty('after')
	})

	it('getCatalog surfaces GraphQL errors instead of timing out', async () => {
		fetchMock.mockResolvedValue(graphResponse({ errors: [{ code: 404, message: 'catalog not found' }] }))

		await expect(sock.getCatalog({ jid: OTHER })).rejects.toMatchObject({
			message: 'GraphQL server error: catalog not found',
			output: { statusCode: 400 }
		})
	})

	it('getCollections for another business sends WAWebQueryProductCollectionsQuery to graph.whatsapp.com/graphql/catalog', async () => {
		fetchMock.mockResolvedValue(
			graphResponse({
				data: {
					xwa_product_catalog_get_collections: {
						collections: [
							{ id: 'c1', name: 'Shoes', status_info: { status: 'APPROVED', can_appeal: 'true' }, products: [product] }
						]
					}
				}
			})
		)

		const result = await sock.getCollections(OTHER, 20)

		expect(query).not.toHaveBeenCalled()
		const { url, body } = sentGraph(0)
		expect(url).toBe(WHATSAPP_CATALOG_GRAPHQL_ENDPOINT)
		expect(body).toEqual({
			access_token: WHATSAPP_CATALOG_GRAPHQL_ACCESS_TOKEN,
			doc_id: QueryIds.CATALOG_COLLECTIONS,
			lang: 'en_US',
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

	it.each([undefined, ME_PN, ME_LID])(
		'getCollections for own account (%s) sends WAWebBizCatalogManagementFetchCollectionsQuery to Facebook GraphQL',
		async jid => {
			serveTokens(['token-1', 'person-1'])
			fetchMock.mockResolvedValue(
				graphResponse({
					data: {
						xfb_whatsapp_catalog_collections: {
							collections: [
								{
									id: 'c1',
									name: 'Shoes',
									status_info: { status: 'APPROVED', can_appeal: 'false' },
									products: [product]
								}
							]
						}
					}
				})
			)

			const result = await sock.getCollections(jid, 15)

			const { url, body } = sentGraph(0)
			expect(url).toBe(FACEBOOK_GRAPHQL_ENDPOINT)
			expect(body).toEqual({
				access_token: 'token-1',
				doc_id: QueryIds.CATALOG_COLLECTIONS_FETCH_OWN,
				locale: 'en_US',
				variables: {
					request: {
						collections: { biz_jid: ME_LID, collection_limit: '15', item_limit: '15', width: '100', height: '100' }
					}
				}
			})
			expect(result.collections[0]).toMatchObject({
				id: 'c1',
				name: 'Shoes',
				status: { status: 'APPROVED', canAppeal: false }
			})
		}
	)

	it('getCollections returns an empty list on GraphQL error code 2498052', async () => {
		fetchMock.mockResolvedValue(graphResponse({ errors: [{ code: 2498052, message: 'no collections' }] }))

		await expect(sock.getCollections(OTHER, 10)).resolves.toEqual({ collections: [] })
	})

	it('getCollections throws when another error comes with code 2498052', async () => {
		fetchMock.mockResolvedValue(
			graphResponse({
				errors: [
					{ code: 2498052, message: 'no collections' },
					{ code: 1, message: 'server error' }
				]
			})
		)

		await expect(sock.getCollections(OTHER, 10)).rejects.toThrow()
	})

	it('parseProductGraphQL parses WA Web enum and boolean values for is_hidden', () => {
		expect(parseProductGraphQL({ id: '1', is_hidden: 'ISHIDDEN_TRUE' }).isHidden).toBe(true)
		expect(parseProductGraphQL({ id: '1', is_hidden: 'TRUE' }).isHidden).toBe(true)
		expect(parseProductGraphQL({ id: '1', is_hidden: 'true' }).isHidden).toBe(true)
		expect(parseProductGraphQL({ id: '1', is_hidden: true }).isHidden).toBe(true)
		expect(parseProductGraphQL({ id: '1', is_hidden: 'ISHIDDEN_FALSE' }).isHidden).toBe(false)
		expect(parseProductGraphQL({ id: '1', is_hidden: 'FALSE' }).isHidden).toBe(false)
		expect(parseProductGraphQL({ id: '1', is_hidden: false }).isHidden).toBe(false)
		expect(parseProductGraphQL({ id: '1', is_hidden: null }).isHidden).toBe(false)
	})
})
