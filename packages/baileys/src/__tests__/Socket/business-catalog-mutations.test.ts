import { jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import { Agent } from 'node:https'
import { operations } from 'protococktail/mex'
import type { BinaryNode } from '../../WABinary'

const query = jest.fn<(node: BinaryNode) => Promise<BinaryNode>>()
const ws = new EventEmitter()
const ME_LID = '147261644390421@lid'

jest.unstable_mockModule('../../Socket/messages-recv', () => ({
	makeMessagesRecvSocket: () => ({
		authState: { creds: { me: { id: '5511888888888:3@s.whatsapp.net', lid: '147261644390421:3@lid' } } },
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
const { FACEBOOK_GRAPHQL_ENDPOINT } = await import('../../Socket/business-graphql')
const { getBinaryNodeChild } = await import('../../WABinary')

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
		{ tag: 'session_cookies', attrs: {}, content: Buffer.from('ignored') },
		{ tag: 'business_person', attrs: { id: actor } },
		{ tag: 'token_type', attrs: {}, content: Buffer.from('Strong') }
	]
})

/** Answers the token IQs like the server: nonce request, then the nonce push, then the exchange */
const serveTokens = (...tokens: [token: string, actor: string][]) => {
	let issued = 0
	query.mockImplementation(async node => {
		if (node.attrs.smax_id === '118') {
			const nonce = `nonce-${issued + 1}`
			// the push races the IQ result, as on the wire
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
	is_hidden: false,
	name: 'Product Title',
	description: 'Description',
	url: null,
	currency: 'INR',
	price: '10000',
	status_info: { status: 'PENDING', can_appeal: false },
	media: { images: [{ id: '1', original_image_url: 'https://o', request_image_url: 'https://r' }] }
}

const create = {
	name: 'Product Title',
	description: 'Description',
	retailerId: 'SKU-01',
	price: 10000,
	currency: 'INR',
	originCountryCode: undefined,
	images: [{ url: 'https://mmg.whatsapp.net/v/t45/product.jpg' }]
}

describe('business catalog mutations over Facebook GraphQL', () => {
	let sock: ReturnType<typeof makeBusinessSocket>

	beforeEach(() => {
		// a fresh socket per test, so the cached token does not leak between them
		ws.removeAllListeners()
		sock = makeBusinessSocket(DEFAULT_CONNECTION_CONFIG)
	})

	afterEach(() => {
		query.mockReset()
		fetchMock.mockReset()
	})

	afterAll(() => fetchMock.mockRestore())

	it('uses the doc ids WA Web ships', () => {
		expect(QueryIds.CATALOG_ADD_PRODUCT).toBe(operations.WAWebBizCatalogManagementAddProductMutation!.id)
		expect(QueryIds.CATALOG_EDIT_PRODUCT).toBe(operations.WAWebBizCatalogManagementEditProductMutation!.id)
		expect(QueryIds.CATALOG_DELETE_PRODUCT).toBe(operations.WAWebBizCatalogManagementDeleteProductMutation!.id)
	})

	it('productCreate fetches the ad account token and posts the add mutation', async () => {
		serveTokens(['token-1', 'person-1'])
		fetchMock.mockResolvedValue(graphResponse({ data: { xfb_whatsapp_catalog_add_product: { product } } }))

		const result = await sock.productCreate({ ...create })

		const [nonceIq, tokenIq] = query.mock.calls.map(([node]) => node)
		expect(nonceIq).toEqual({
			tag: 'iq',
			attrs: { to: '@s.whatsapp.net', type: 'get', xmlns: 'fb:thrift_iq', smax_id: '118' }
		})
		expect(tokenIq!.attrs).toEqual({ to: '@s.whatsapp.net', type: 'get', xmlns: 'fb:thrift_iq', smax_id: '104' })
		const code = getBinaryNodeChild(getBinaryNodeChild(tokenIq, 'parameters'), 'code')
		expect(code?.content).toBe('nonce-1')

		expect(fetchMock).toHaveBeenCalledTimes(1)
		const { url, init, body } = sentGraph(0)
		expect(url).toBe(FACEBOOK_GRAPHQL_ENDPOINT)
		expect(url).toBe('https://graph.facebook.com/graphql')
		expect(init.method).toBe('POST')
		expect(init.headers).toMatchObject({ 'Content-Type': 'application/json', 'X-WA-Device-ID': '3' })
		expect(body).toEqual({
			access_token: 'token-1',
			doc_id: QueryIds.CATALOG_ADD_PRODUCT,
			locale: 'en_US',
			variables: {
				input: {
					actor_id: 'person-1',
					product: {
						biz_jid: ME_LID,
						width: 100,
						height: 100,
						product_info: {
							name: 'Product Title',
							description: 'Description',
							retailer_id: 'SKU-01',
							currency: 'INR',
							price: '10000',
							is_hidden: false,
							compliance_category: 'COUNTRY_ORIGIN_EXEMPT',
							media: { image: [{ url: 'https://mmg.whatsapp.net/v/t45/product.jpg' }] }
						}
					}
				}
			}
		})
		expect(result).toEqual({
			id: '7000000000000001',
			imageUrls: { requested: 'https://r', original: 'https://o' },
			reviewStatus: { whatsapp: 'PENDING' },
			availability: 'in stock',
			name: 'Product Title',
			retailerId: 'SKU-01',
			url: undefined,
			description: 'Description',
			price: 10000,
			currency: 'INR',
			isHidden: false
		})
	})

	it('caches the token across mutations and sends the edit and delete mutations', async () => {
		serveTokens(['token-1', 'person-1'])
		fetchMock
			.mockResolvedValueOnce(graphResponse({ data: { xfb_whatsapp_catalog_edit_product: { product } } }))
			.mockResolvedValueOnce(graphResponse({ data: { xfb_whatsapp_catalog_delete_product: { deleted_count: 2 } } }))

		const update = {
			name: create.name,
			description: create.description,
			retailerId: create.retailerId,
			price: create.price,
			currency: create.currency,
			images: create.images
		}
		await expect(sock.productUpdate('7000000000000001', { ...update, isHidden: true })).resolves.toMatchObject({
			id: '7000000000000001'
		})
		await expect(sock.productDelete(['1', '2'])).resolves.toEqual({ deleted: 2 })

		expect(query).toHaveBeenCalledTimes(2)
		const edit = sentGraph(0).body
		expect(edit.doc_id).toBe(QueryIds.CATALOG_EDIT_PRODUCT)
		expect(edit.variables.input.product).toMatchObject({
			biz_jid: ME_LID,
			product_id: '7000000000000001',
			product_info: { name: 'Product Title', is_hidden: true }
		})
		expect(edit.variables.input.product.product_info).not.toHaveProperty('compliance_category')
		expect(sentGraph(1).body).toEqual({
			access_token: 'token-1',
			doc_id: QueryIds.CATALOG_DELETE_PRODUCT,
			locale: 'en_US',
			variables: { input: { biz_jid: ME_LID, product_ids: ['1', '2'], actor_id: 'person-1' } }
		})
	})

	it('surfaces GraphQL errors without refreshing the token', async () => {
		serveTokens(['token-1', 'person-1'])
		fetchMock.mockResolvedValue(graphResponse({ errors: [{ code: 2859017, message: 'business banned' }] }))

		await expect(sock.productDelete(['1'])).rejects.toMatchObject({
			message: 'GraphQL server error: business banned',
			output: { statusCode: 400 },
			data: { errors: [{ code: 2859017 }] }
		})
		expect(fetchMock).toHaveBeenCalledTimes(1)
		expect(query).toHaveBeenCalledTimes(2)
	})

	it('invalidates a rejected token and retries once with a new one', async () => {
		serveTokens(['token-old', 'person-old'], ['token-new', 'person-new'])
		fetchMock
			.mockResolvedValueOnce(graphResponse({ errors: [{ code: 190, message: 'expired token' }] }))
			.mockResolvedValueOnce(graphResponse({ data: { xfb_whatsapp_catalog_delete_product: { deleted_count: 1 } } }))

		await expect(sock.productDelete(['1'])).resolves.toEqual({ deleted: 1 })

		expect(query).toHaveBeenCalledTimes(4)
		expect(getBinaryNodeChild(getBinaryNodeChild(query.mock.calls[3]![0], 'parameters'), 'code')?.content).toBe(
			'nonce-2'
		)
		expect(sentGraph(0).body).toMatchObject({
			access_token: 'token-old',
			variables: { input: { actor_id: 'person-old' } }
		})
		expect(sentGraph(1).body).toMatchObject({
			access_token: 'token-new',
			variables: { input: { actor_id: 'person-new' } }
		})
	})

	it('gives up after the refreshed token is rejected too', async () => {
		serveTokens(['token-1', 'person-1'], ['token-2', 'person-2'], ['token-3', 'person-3'])
		fetchMock.mockImplementation(async () => graphResponse({ error: { code: 190, message: 'expired token' } }, 401))

		await expect(sock.productDelete(['1'])).rejects.toMatchObject({ output: { statusCode: 401 } })
		expect(fetchMock).toHaveBeenCalledTimes(2)

		// the rejected token is not reused
		fetchMock.mockResolvedValueOnce(
			graphResponse({ data: { xfb_whatsapp_catalog_delete_product: { deleted_count: 1 } } })
		)
		await sock.productDelete(['1'])
		expect(sentGraph(2).body.access_token).toBe('token-3')
	})

	it('reports when the token needs recovery on the primary device', async () => {
		query.mockResolvedValue({
			tag: 'iq',
			attrs: { type: 'result' },
			content: [{ tag: 'result', attrs: { status: 'RecoveryRequired', email: 'a***@example.com' } }]
		})

		await expect(sock.productDelete(['1'])).rejects.toMatchObject({ output: { statusCode: 403 } })
		expect(fetchMock).not.toHaveBeenCalled()
	})

	it('posts through a Node fetchAgent instead of connecting directly', async () => {
		serveTokens(['token-1', 'person-1'])
		const hosts: string[] = []
		class RefusingAgent extends Agent {
			createConnection(options: { host?: string }): never {
				hosts.push(options.host!)
				throw new Error('reached the agent')
			}
		}

		sock = makeBusinessSocket({ ...DEFAULT_CONNECTION_CONFIG, fetchAgent: new RefusingAgent() })
		await expect(sock.productCreate({ ...create })).rejects.toThrow('reached the agent')
		expect(hosts).toEqual(['graph.facebook.com'])
		expect(fetchMock).not.toHaveBeenCalled()
	})
})
