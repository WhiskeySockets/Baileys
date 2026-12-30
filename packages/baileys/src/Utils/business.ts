import { Boom } from '@hapi/boom'
import { createHash } from 'crypto'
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
import { describeError } from './describe-error'
import { generateMessageIDV2 } from './generics'
import type { ILogger } from './logger'
import { getStream, getUrlFromDirectPath } from './messages-media'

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

/** A collection returned by either catalog endpoint. */
export type GraphQLCollection = {
	id: string
	name?: string | null
	status_info?: { status?: string | null; can_appeal?: boolean | string | null } | null
	products?: GraphQLCatalogProduct[] | null
}

/** Collections returned by the catalog list query. */
export type GraphQLCollectionsResponse = { collections?: GraphQLCollection[] | null } | null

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
export const toProductGraphQLInput = (product: ProductCreate | ProductUpdate): GraphQLProductInfo => {
	const image = product.images.map(img => {
		if (!('url' in img)) {
			throw new Boom('Expected img for product to already be uploaded', { statusCode: 400 })
		}

		return { url: img.url.toString() }
	})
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

/** Converts the collection shared by list and detail queries. */
export const parseCollectionGraphQL = (collection: GraphQLCollection): CatalogCollection => ({
	id: collection.id,
	name: collection.name ?? '',
	products: (collection.products ?? []).map(parseProductGraphQL),
	status: {
		status: collection.status_info?.status ?? '',
		canAppeal: isTrue(collection.status_info?.can_appeal)
	}
})

export const parseCollectionsGraphQL = (response: GraphQLCollectionsResponse) => ({
	collections: (response?.collections ?? []).map(parseCollectionGraphQL)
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

/** Cart returned by WAWebBizGraphQLRefreshCartJobQuery. */
export type GraphQLCart = {
	price_details?: {
		total_amount?: string | number
		subtotal_amount?: string | number
		currency?: string
		price_status?: string
	}
	products?: {
		id?: string
		name?: string
		price?: string | number
		currency?: string
		product_availability?: string
		max_available?: number
		sale_price?: { price?: string | number; start_date?: string; end_date?: string }
		media?: { images?: { request_image_url?: string }[] }
		variant_info?: GraphQLVariants
	}[]
}

type GraphQLVariants = { variant_properties?: { name?: string; value?: string }[] }

const variantProperties = (info?: GraphQLVariants) =>
	info?.variant_properties?.flatMap(({ name, value }) =>
		typeof name === 'string' && typeof value === 'string' ? [{ name, value }] : []
	) ?? []

/** Converts the product availability and price summary from a cart refresh. */
export const parseCartGraphQL = (cart?: GraphQLCart) => {
	if (!Array.isArray(cart?.products)) throw new Boom('Missing cart products', { statusCode: 502 })
	const price = cart.price_details
	return {
		price: {
			total: price?.total_amount?.toString(),
			subtotal: price?.subtotal_amount?.toString(),
			currency: price?.currency,
			status: price?.price_status
		},
		products: cart.products.map(item => {
			if (!item?.id) throw new Boom('Missing cart product ID', { statusCode: 502 })
			const sale = item.sale_price
			return {
				id: item.id,
				name: item.name ?? undefined,
				price: item.price?.toString(),
				currency: item.currency ?? undefined,
				status: item.product_availability ?? undefined,
				maxAvailable: item.max_available ?? undefined,
				imageUrl: item.media?.images?.[0]?.request_image_url ?? undefined,
				salePrice: sale
					? { price: sale.price?.toString(), startDate: sale.start_date, endDate: sale.end_date }
					: undefined,
				properties: variantProperties(item.variant_info)
			}
		})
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
					variant_info?: GraphQLVariants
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
		...(order.creation_time_stamp !== undefined &&
			order.creation_time_stamp !== null && { createdAt: Number(order.creation_time_stamp) }),
		price: {
			...(order.price_details?.subtotal_amount !== undefined &&
				order.price_details?.subtotal_amount !== null && { subtotal: Number(order.price_details.subtotal_amount) }),
			total: Number(order.price_details?.total_amount ?? 0),
			currency: order.price_details?.currency ?? ''
		},
		products: (order.products ?? []).map<OrderProduct>(product => ({
			id: product.id,
			name: product.name ?? '',
			...(product.media?.images?.[0]?.id && { thumbnailId: product.media.images[0].id }),
			...(product.variant_info?.variant_properties && { properties: variantProperties(product.variant_info) }),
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

export const toProductNode = (productId: string | undefined, product: ProductCreate | ProductUpdate) => {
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
				if (!('url' in img)) {
					throw new Boom('Expected img for product to already be uploaded', { statusCode: 400 })
				}

				return {
					tag: 'image',
					attrs: {},
					content: [
						{
							tag: 'url',
							attrs: {},
							content: Buffer.from(img.url.toString())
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
	product = {
		...product,
		images: product.images
			? await uploadingNecessaryImages(product.images, waUploadToServer, timeoutMs, logger)
			: product.images
	}
	return product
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
	const results = await Promise.all(
		images.map<Promise<{ url: string }>>(async img => {
			if ('url' in img) {
				const url = img.url.toString()
				if (url.includes('.whatsapp.net')) {
					return { url }
				}
			}

			const { stream } = await getStream(img)
			const hasher = createHash('sha256')

			const filePath = join(tmpdir(), 'img' + generateMessageIDV2())
			const encFileWriteStream = createWriteStream(filePath)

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

				const { directPath } = await waUploadToServer(filePath, {
					mediaType: 'product-catalog-image',
					fileEncSha256B64: sha,
					timeoutMs
				})

				return { url: getUrlFromDirectPath(directPath) }
			} finally {
				await fs.unlink(filePath).catch(err => {
					if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
						logger?.warn({ err: describeError(err) }, 'failed to delete temp product image file')
					}
				})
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
