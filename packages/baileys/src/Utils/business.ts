import { Boom } from '@hapi/boom'
import { createHash } from 'crypto'
import { once } from 'events'
import { createWriteStream, promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { pipeline } from 'stream/promises'
import type {
	CatalogCollection,
	CatalogStatus,
	OrderDetails,
	OrderProduct,
	Product,
	ProductCreate,
	ProductUpdate,
	WAMediaUpload,
	WAMediaUploadFunction
} from '../Types'
import { type BinaryNode, getBinaryNodeChild, getBinaryNodeChildren, getBinaryNodeChildString } from '../WABinary'
import { generateMessageIDV2 } from './generics'
import type { ILogger } from './logger'
import {
	getStream,
	getUrlFromDirectPath,
	isUsableUploadDirectPath,
	isUsableUploadUrl,
	isWhatsAppMediaHost,
	safeUploadLogger,
	uploadErrorLogFields
} from './messages-media'

export const parseCatalogNode = (node: BinaryNode) => {
	const catalogNode = getBinaryNodeChild(node, 'product_catalog')
	const products = getBinaryNodeChildren(catalogNode, 'product').map(parseProductNode)
	const paging = getBinaryNodeChild(catalogNode, 'paging')

	return {
		products,
		nextPageCursor: paging ? getBinaryNodeChildString(paging, 'after') : undefined
	}
}

/** A product as the catalog GraphQL queries return it (WAWebBizParseProductGraphql) */
export type GraphQLCatalogProduct = {
	id: string
	retailer_id?: string | null
	is_hidden?: boolean | string | null
	name?: string | null
	description?: string | null
	url?: string | null
	currency?: string | null
	price?: string | number | null
	status_info?: { status?: string | null; can_appeal?: boolean | string | null } | null
	media?: { images?: { original_image_url?: string | null; request_image_url?: string | null }[] | null } | null
}

/** Response of WAWebQueryCatalogQuery (`xwa_product_catalog_get_product_catalog`) */
export type GraphQLCatalogResponse = {
	product_catalog?: {
		products?: GraphQLCatalogProduct[] | null
		paging?: { before?: string | null; after?: string | null } | null
	} | null
} | null

/** Response of WAWebQueryProductCollectionsQuery (`xwa_product_catalog_get_collections`) */
export type GraphQLCollectionsResponse = {
	collections?:
		| {
				id: string
				name?: string | null
				status_info?: { status?: string | null; can_appeal?: boolean | string | null } | null
				products?: GraphQLCatalogProduct[] | null
		  }[]
		| null
} | null

const isTrue = (value: boolean | string | null | undefined) =>
	value === true || value === 'true' || value === 'TRUE' || value === 'ISHIDDEN_TRUE'

export const parseProductGraphQL = (product: GraphQLCatalogProduct): Product => {
	const image = product.media?.images?.[0]
	return {
		id: product.id,
		imageUrls: {
			requested: image?.request_image_url ?? '',
			original: image?.original_image_url ?? ''
		},
		reviewStatus: { whatsapp: product.status_info?.status ?? '' },
		availability: 'in stock',
		name: product.name ?? '',
		retailerId: product.retailer_id ?? undefined,
		url: product.url ?? undefined,
		description: product.description ?? '',
		price: Number(product.price ?? 0),
		currency: product.currency ?? '',
		isHidden: isTrue(product.is_hidden)
	}
}

/** `product_info` of the catalog add/edit mutations (WAWebBizCatalogManagementParseProductGraphql.productModelToGraphQLInput) */
export type GraphQLProductInfo = {
	name: string
	media: { image: { url: string }[] }
	is_hidden?: boolean
	description?: string
	url?: string
	retailer_id?: string
	currency?: string
	price?: string
	compliance_info?: { country_code_origin: string }
	compliance_category?: 'COUNTRY_ORIGIN_EXEMPT'
}

/** Response of WAWebBizCatalogManagementAddProductMutation / EditProductMutation */
export type GraphQLProductMutationResponse = {
	xfb_whatsapp_catalog_add_product?: { product?: GraphQLCatalogProduct | null } | null
	xfb_whatsapp_catalog_edit_product?: { product?: GraphQLCatalogProduct | null } | null
}

/** Response of WAWebBizCatalogManagementDeleteProductMutation */
export type GraphQLProductDeleteResponse = {
	xfb_whatsapp_catalog_delete_product?: { deleted_count?: number | null } | null
}

/** Builds `product_info` from a product whose images were already uploaded */
// a product is read once into a snapshot: a throwing or mutating
// getter must not escape raw, or validate one value and send another
const snapshotProduct = (product: ProductCreate | ProductUpdate): ProductCreate | ProductUpdate => {
	let snapshot: ProductCreate | ProductUpdate
	try {
		const images = product.images
		snapshot = {
			name: product.name,
			description: product.description,
			url: product.url,
			retailerId: product.retailerId,
			currency: product.currency,
			price: product.price,
			isHidden: product.isHidden,
			...('originCountryCode' in product ? { originCountryCode: product.originCountryCode } : {}),
			images: Array.isArray(images) ? [...images] : images
		} as ProductCreate | ProductUpdate
	} catch {
		throw new Boom('Invalid product', { statusCode: 400 })
	}

	// validated outside the guard above: telling a validation Boom from a
	// getter's error in the catch would read the untrusted error's isBoom
	// (Boom's Symbol.hasInstance), and a throwing isBoom getter would
	// escape raw in place of the invalid-product error
	for (const field of ['name', 'description', 'url', 'retailerId', 'currency', 'originCountryCode'] as const) {
		const value = (snapshot as Record<string, unknown>)[field]
		if (value !== undefined && typeof value !== 'string') {
			throw new Boom('Invalid product', { statusCode: 400 })
		}
	}

	if (
		(snapshot.price !== undefined && (typeof snapshot.price !== 'number' || !Number.isFinite(snapshot.price))) ||
		(snapshot.isHidden !== undefined && typeof snapshot.isHidden !== 'boolean')
	) {
		throw new Boom('Invalid product', { statusCode: 400 })
	}

	return snapshot
}

const productImageUrl = (img: WAMediaUpload): string => {
	if (!img || typeof img !== 'object') {
		throw new Boom('Expected img for product to already be uploaded', { statusCode: 400 })
	}

	let hasUrl: boolean
	try {
		hasUrl = 'url' in img
	} catch {
		throw new Boom('Invalid product', { statusCode: 400 })
	}

	if (!hasUrl) {
		throw new Boom('Expected img for product to already be uploaded', { statusCode: 400 })
	}

	try {
		const url = (img as { url: unknown }).url
		return (url as { toString: () => string }).toString()
	} catch {
		throw new Boom('Invalid product', { statusCode: 400 })
	}
}

export const toProductGraphQLInput = (givenProduct: ProductCreate | ProductUpdate): GraphQLProductInfo => {
	const product = snapshotProduct(givenProduct)
	if (!Array.isArray(product.images)) {
		throw new Boom('Invalid product', { statusCode: 400 })
	}

	const image = product.images.map(img => ({ url: productImageUrl(img) }))
	const info: GraphQLProductInfo = { name: product.name, media: { image } }
	if (typeof product.isHidden !== 'undefined') {
		info.is_hidden = product.isHidden
	}

	if (product.description) {
		info.description = product.description
	}

	if (product.url) {
		info.url = product.url
	}

	if (product.retailerId) {
		info.retailer_id = product.retailerId
	}

	if (typeof product.price !== 'undefined' && product.price !== null) {
		info.currency = product.currency
		info.price = product.price.toString()
	}

	if ('originCountryCode' in product) {
		if (typeof product.originCountryCode === 'undefined') {
			info.compliance_category = 'COUNTRY_ORIGIN_EXEMPT'
		} else {
			info.compliance_info = { country_code_origin: product.originCountryCode }
		}
	}

	return info
}

export const parseCatalogGraphQL = (response: GraphQLCatalogResponse) => {
	const catalog = response?.product_catalog
	return {
		products: (catalog?.products ?? []).map(parseProductGraphQL),
		nextPageCursor: catalog?.paging?.after || undefined
	}
}

export const parseCollectionsGraphQL = (response: GraphQLCollectionsResponse) => ({
	collections: (response?.collections ?? []).map<CatalogCollection>(collection => ({
		id: collection.id,
		name: collection.name ?? '',
		products: (collection.products ?? []).map(parseProductGraphQL),
		status: {
			status: collection.status_info?.status ?? '',
			canAppeal: isTrue(collection.status_info?.can_appeal)
		}
	}))
})

export const parseCollectionsNode = (node: BinaryNode) => {
	const collectionsNode = getBinaryNodeChild(node, 'collections')
	const collections = getBinaryNodeChildren(collectionsNode, 'collection').map<CatalogCollection>(collectionNode => {
		const id = getBinaryNodeChildString(collectionNode, 'id')!
		const name = getBinaryNodeChildString(collectionNode, 'name')!

		const products = getBinaryNodeChildren(collectionNode, 'product').map(parseProductNode)
		return {
			id,
			name,
			products,
			status: parseStatusInfo(collectionNode)
		}
	})

	return {
		collections
	}
}

/** Response of WAWebBizQueryOrderJobQuery (`xwa_checkout_get_order_info`) */
export type GraphQLOrderDetailsResponse = {
	order?: {
		creation_time_stamp?: string | number | null
		products?:
			| {
					id: string
					name?: string | null
					price?: string | number | null
					currency?: string | null
					quantity?: string | number | null
					media?: { images?: { id?: string | null; request_image_url?: string | null }[] | null } | null
			  }[]
			| null
		price_details?: {
			subtotal_amount?: string | number | null
			total_amount?: string | number | null
			currency?: string | null
		} | null
	} | null
} | null

export const parseOrderDetailsGraphQL = (response: GraphQLOrderDetailsResponse): OrderDetails => {
	const order = response?.order
	if (!order) {
		throw new Boom('Unexpected xwa_checkout_get_order_info response, order is missing', { statusCode: 500 })
	}

	return {
		price: {
			total: Number(order.price_details?.total_amount ?? 0),
			currency: order.price_details?.currency ?? ''
		},
		products: (order.products ?? []).map<OrderProduct>(product => ({
			id: product.id,
			name: product.name ?? '',
			imageUrl: product.media?.images?.[0]?.request_image_url ?? '',
			price: Number(product.price ?? 0),
			currency: product.currency ?? '',
			quantity: Number(product.quantity ?? 0)
		}))
	}
}

export const parseOrderDetailsNode = (node: BinaryNode) => {
	const orderNode = getBinaryNodeChild(node, 'order')
	const products = getBinaryNodeChildren(orderNode, 'product').map<OrderProduct>(productNode => {
		const imageNode = getBinaryNodeChild(productNode, 'image')!
		return {
			id: getBinaryNodeChildString(productNode, 'id')!,
			name: getBinaryNodeChildString(productNode, 'name')!,
			imageUrl: getBinaryNodeChildString(imageNode, 'url')!,
			price: +getBinaryNodeChildString(productNode, 'price')!,
			currency: getBinaryNodeChildString(productNode, 'currency')!,
			quantity: +getBinaryNodeChildString(productNode, 'quantity')!
		}
	})

	const priceNode = getBinaryNodeChild(orderNode, 'price')

	const orderDetails: OrderDetails = {
		price: {
			total: +getBinaryNodeChildString(priceNode, 'total')!,
			currency: getBinaryNodeChildString(priceNode, 'currency')!
		},
		products
	}

	return orderDetails
}

export const toProductNode = (productId: string | undefined, givenProduct: ProductCreate | ProductUpdate) => {
	const product = snapshotProduct(givenProduct)
	if (!Array.isArray(product.images)) {
		throw new Boom('Invalid product', { statusCode: 400 })
	}

	const attrs: BinaryNode['attrs'] = {}
	const content: BinaryNode[] = []

	if (typeof productId !== 'undefined') {
		content.push({
			tag: 'id',
			attrs: {},
			content: Buffer.from(productId)
		})
	}

	if (typeof product.name !== 'undefined') {
		content.push({
			tag: 'name',
			attrs: {},
			content: Buffer.from(product.name)
		})
	}

	if (typeof product.description !== 'undefined') {
		content.push({
			tag: 'description',
			attrs: {},
			content: Buffer.from(product.description)
		})
	}

	if (typeof product.retailerId !== 'undefined') {
		content.push({
			tag: 'retailer_id',
			attrs: {},
			content: Buffer.from(product.retailerId)
		})
	}

	if (product.images.length) {
		content.push({
			tag: 'media',
			attrs: {},
			content: product.images.map(img => {
				return {
					tag: 'image',
					attrs: {},
					content: [
						{
							tag: 'url',
							attrs: {},
							content: Buffer.from(productImageUrl(img))
						}
					]
				}
			})
		})
	}

	if (typeof product.price !== 'undefined') {
		content.push({
			tag: 'price',
			attrs: {},
			content: Buffer.from(product.price.toString())
		})
	}

	if (typeof product.currency !== 'undefined') {
		content.push({
			tag: 'currency',
			attrs: {},
			content: Buffer.from(product.currency)
		})
	}

	if ('originCountryCode' in product) {
		if (typeof product.originCountryCode === 'undefined') {
			attrs['compliance_category'] = 'COUNTRY_ORIGIN_EXEMPT'
		} else {
			content.push({
				tag: 'compliance_info',
				attrs: {},
				content: [
					{
						tag: 'country_code_origin',
						attrs: {},
						content: Buffer.from(product.originCountryCode)
					}
				]
			})
		}
	}

	if (typeof product.isHidden !== 'undefined') {
		attrs['is_hidden'] = product.isHidden.toString()
	}

	const node: BinaryNode = {
		tag: 'product',
		attrs,
		content
	}
	return node
}

export const parseProductNode = (productNode: BinaryNode) => {
	const isHidden = productNode.attrs.is_hidden === 'true'
	const id = getBinaryNodeChildString(productNode, 'id')!

	const mediaNode = getBinaryNodeChild(productNode, 'media')!
	const statusInfoNode = getBinaryNodeChild(productNode, 'status_info')!

	const product: Product = {
		id,
		imageUrls: parseImageUrls(mediaNode),
		reviewStatus: {
			whatsapp: getBinaryNodeChildString(statusInfoNode, 'status')!
		},
		availability: 'in stock',
		name: getBinaryNodeChildString(productNode, 'name')!,
		retailerId: getBinaryNodeChildString(productNode, 'retailer_id'),
		url: getBinaryNodeChildString(productNode, 'url'),
		description: getBinaryNodeChildString(productNode, 'description')!,
		price: +getBinaryNodeChildString(productNode, 'price')!,
		currency: getBinaryNodeChildString(productNode, 'currency')!,
		isHidden
	}

	return product
}

/**
 * Uploads images not already uploaded to WA's servers
 */
export async function uploadingNecessaryImagesOfProduct<T extends ProductUpdate | ProductCreate>(
	product: T,
	waUploadToServer: WAMediaUploadFunction,
	timeoutMs = 30_000,
	logger?: ILogger
) {
	const snapshot = snapshotProduct(product) as T
	const images = snapshot.images

	return {
		...snapshot,
		images: images ? await uploadingNecessaryImages(images, waUploadToServer, timeoutMs, logger) : images
	}
}

/**
 * Uploads images not already uploaded to WA's servers
 */
export const uploadingNecessaryImages = async (
	images: WAMediaUpload[],
	waUploadToServer: WAMediaUploadFunction,
	timeoutMs = 30_000,
	logger?: ILogger
) => {
	if (!Array.isArray(images)) {
		throw new Boom('Invalid product', { statusCode: 400 })
	}

	const results = await Promise.all(
		images.map<Promise<{ url: string }>>(async img => {
			let hostedUrl: string | undefined
			try {
				if (img && typeof img === 'object' && 'url' in img) {
					const url = (img as { url: { toString: () => string } }).url.toString()
					// already hosted means an https URL on a WhatsApp
					// media host itself, not a string containing one:
					// 'mmg.whatsapp.net.evil.example' is not hosted. It
					// must also pass the locator rules every other upload
					// URL passes (no root path, backslash, empty userinfo,
					// format characters or whitespace) and carry no
					// explicit port: a hosted image is on the default
					// port, and ':443' already normalizes away in parsed
					try {
						const parsed = new URL(url)
						if (
							parsed.protocol === 'https:' &&
							!parsed.port &&
							isUsableUploadUrl(url) &&
							isWhatsAppMediaHost(parsed.hostname)
						) {
							hostedUrl = url
						}
					} catch {}
				}
			} catch {
				throw new Boom('Invalid product', { statusCode: 400 })
			}

			if (hostedUrl) {
				return { url: hostedUrl }
			}

			const { stream } = await getStream(img)
			const hasher = createHash('sha256')

			const filePath = join(tmpdir(), 'img' + generateMessageIDV2())
			const encFileWriteStream = createWriteStream(filePath, { mode: 0o600, flags: 'wx' })
			// 'wx' refuses a file that is already there; cleanup may only
			// remove the file this call created, never one planted at the
			// same path before it
			let createdTmpFile = false
			encFileWriteStream.once('open', () => {
				createdTmpFile = true
			})
			// an open racing a source failure can error after the
			// pipeline has settled and dropped its own listener
			encFileWriteStream.on('error', () => {})

			try {
				await pipeline(
					stream,
					async function* (source) {
						for await (const block of source) {
							hasher.update(block)
							yield block
						}
					},
					encFileWriteStream
				)

				const sha = hasher.digest('base64')

				const upload = await waUploadToServer(filePath, {
					mediaType: 'product-catalog-image',
					fileEncSha256B64: sha,
					timeoutMs
				})
				let directPath: unknown
				try {
					directPath = upload?.directPath
				} catch {}

				if (!isUsableUploadDirectPath(directPath)) {
					throw new Boom('Product image upload returned no direct path', { statusCode: 502 })
				}

				return { url: getUrlFromDirectPath(directPath) }
			} finally {
				// unlink only once the file is closed: a source that
				// fails before the open finishes would otherwise leave
				// the file created after this check, never removed
				if (!encFileWriteStream.closed) {
					await once(encFileWriteStream, 'close').catch(() => {})
				}

				if (createdTmpFile) {
					await fs.unlink(filePath).catch(err => {
						let code: unknown
						try {
							code = (err as NodeJS.ErrnoException)?.code
						} catch {}

						if (code !== 'ENOENT') {
							safeUploadLogger(logger)?.warn(uploadErrorLogFields(err), 'failed to remove temporary product image file')
						}
					})
				}
			}
		})
	)
	return results
}

const parseImageUrls = (mediaNode: BinaryNode) => {
	const imgNode = getBinaryNodeChild(mediaNode, 'image')
	return {
		requested: getBinaryNodeChildString(imgNode, 'request_image_url')!,
		original: getBinaryNodeChildString(imgNode, 'original_image_url')!
	}
}

const parseStatusInfo = (mediaNode: BinaryNode): CatalogStatus => {
	const node = getBinaryNodeChild(mediaNode, 'status_info')
	return {
		status: getBinaryNodeChildString(node, 'status')!,
		canAppeal: getBinaryNodeChildString(node, 'can_appeal') === 'true'
	}
}
