import type { WAMediaUpload } from './Message'

/** WhatsApp's raw catalog answer. `getCatalog()` returns parsed products instead. */
export type CatalogResult = {
	/** The products, and the cursors of the pages around them. */
	data: {
		/** Where this page is in the catalog. */
		paging: {
			/** The cursors of the pages around it. */
			cursors: {
				/** The cursor of the page before. */
				before: string
				/** The cursor of the page after. */
				after: string
			}
		}
		// eslint-disable-next-line @typescript-eslint/no-explicit-any

		/** The products. */
		data: any[]
	}
}

/** WhatsApp's raw answer to a new product. `productCreate()` returns a {@link Product} instead. */
export type ProductCreateResult = {
	/** The product. */
	data: {
		/** The new product. */
		product: {}
	}
}

/** The result of WhatsApp's review of a collection. */
export type CatalogStatus = {
	/** The result, for example `'APPROVED'`. */
	status: string
	/** Whether you can ask for another review. */
	canAppeal: boolean
}

/** A group of products in a catalog. */
export type CatalogCollection = {
	/** The collection's ID. */
	id: string
	/** The collection's name. */
	name: string
	/** The products in it. */
	products: Product[]

	/** The result of WhatsApp's review. */
	status: CatalogStatus
}

/** Whether a product can be bought. Baileys always reports `'in stock'`. */
export type ProductAvailability = 'in stock'

/** What new and existing products have in common. */
export type ProductBase = {
	/** The product's name. */
	name: string
	/** Your own ID for the product, such as an SKU. */
	retailerId?: string
	/** A link to the product on your site. */
	url?: string
	/** The product's description. */
	description: string
	/** The price times 1000: `6500` is 6.50. */
	price: number
	/** The currency's code, for example `'EUR'`. */
	currency: string
	/** Whether customers can't see the product. */
	isHidden?: boolean
}

/** A new product for `productCreate()`. */
export type ProductCreate = ProductBase & {
	/** The country the product comes from, as two letters. `undefined` for none. */
	originCountryCode: string | undefined
	/** The product's pictures. */
	images: WAMediaUpload[]
}

/** The new version of a product for `productUpdate()`. */
export type ProductUpdate = Omit<ProductCreate, 'originCountryCode'>

/** A product in a catalog. */
export type Product = ProductBase & {
	/** The product's ID. */
	id: string
	/** Links to the product's first image: `requested` is scaled down, `original` isn't. */
	imageUrls: { [_: string]: string }
	/** The result of WhatsApp's review, in `whatsapp`. */
	reviewStatus: { [_: string]: string }
	/** Whether the product can be bought. */
	availability: ProductAvailability
}

/** What an order costs. */
export type OrderPrice = {
	/** The currency's code, for example `'EUR'`. */
	currency: string
	/** The subtotal times 1000 when supplied by the catalog. */
	subtotal?: number
	/** The total times 1000: `6500` is 6.50. */
	total: number
}

/** A product in an order. */
export type OrderProduct = {
	/** The product's ID. */
	id: string
	/** Selected variant options, if present. */
	properties?: ProductVariantProperty[]
	/** ID of the first product image. */
	thumbnailId?: string
	/** A link to the product's image. */
	imageUrl: string
	/** The product's name. */
	name: string
	/** How many were ordered. */
	quantity: number

	/** The currency's code, for example `'EUR'`. */
	currency: string
	/** The price of one, times 1000: `6500` is 6.50. */
	price: number
}

/** What a customer ordered, from `getOrderDetails()`. */
export type OrderDetails = {
	/** Creation timestamp returned by the seller-aware order query. */
	createdAt?: number
	/** What the order costs. */
	price: OrderPrice
	/** The products in it. */
	products: OrderProduct[]
}

/** Marks where the next page of a catalog starts. */
export type CatalogCursor = string

/** Which part of a catalog `getCatalog()` reads. */
export type GetCatalogOptions = {
	/** Where to start: `nextPageCursor` of the page before. */
	cursor?: CatalogCursor
	/** How many products to get. */
	limit?: number

	/** The business. Your own catalog by default. */
	jid?: string
}

/** Edits to the name or product membership of a collection. */
export type CollectionUpdate = {
	/** New name. */
	name?: string
	/** Product IDs to include. */
	add?: readonly string[]
	/** Product IDs to take out. */
	remove?: readonly string[]
}

/** A collection's old and new positions in the list. */
export type CollectionMove = {
	/** Collection ID. */
	id: string
	/** Current index. */
	fromIndex: number
	/** Destination index. */
	toIndex: number
}

/** The collection ID and review status after a save. */
export type CollectionResult = {
	/** Saved collection ID. */
	id: string
	/** WhatsApp's review status. */
	reviewStatus: string
}

/** A product option selected by a customer. */
export type ProductVariantProperty = {
	/** The option, such as size. */
	name: string
	/** The selected value. */
	value: string
}

/** Current cart values from WhatsApp. Amounts retain the server's precision. */
export type RefreshedCart = {
	/** Totals as returned by WhatsApp, when available. */
	price: {
		/** Total amount. */
		total?: string
		/** Subtotal before adjustments. */
		subtotal?: string
		/** Currency code. */
		currency?: string
		/** Whether a price could be calculated. */
		status?: string
	}
	/** Current prices and availability for the requested products. */
	products: {
		/** Product ID. */
		id: string
		/** Product name. */
		name?: string
		/** Unit price. */
		price?: string
		/** Currency code. */
		currency?: string
		/** Current availability. */
		status?: string
		/** Maximum quantity available. */
		maxAvailable?: number
		/** Promotional price and dates. */
		salePrice?: {
			/** Discounted unit price. */
			price?: string
			/** Start date of the promotion. */
			startDate?: string
			/** End date of the promotion. */
			endDate?: string
		}
		/** First image, if supplied. */
		imageUrl?: string
		/** Selected variant options. */
		properties: ProductVariantProperty[]
	}[]
}
