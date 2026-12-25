import type { BinaryNode } from '../../WABinary/types'
import type { BusinessAgent } from '../BusinessAgent'
import type { ChatNoteInput, QuickReplyAction, UpdateBussinesProfileProps } from '../Bussines'
import type { WABusinessProfile } from '../index'
import type { LabelActionBody } from '../Label'
import type { WAMediaUpload } from '../Message'
import type {
	CollectionMove,
	CollectionUpdate,
	CollectionResult,
	CatalogCollection,
	GetCatalogOptions,
	RefreshedCart,
	OrderDetails,
	Product,
	ProductCreate,
	ProductUpdate
} from '../Product'

/**
 * WhatsApp Business: profile, catalog, orders, labels, quick replies and chat assignments. Changing any of
 * them needs a WhatsApp Business account.
 *
 * @see https://baileys.wiki/features/business
 */
export type WASocketBusiness = {
	/**
	 * Saves a private text note for an individual business chat.
	 * @param jid - The chat LID or a phone address with a known local LID.
	 * @param note - Pass the existing ID and creation time when editing.
	 * @returns The ID of the saved note.
	 */
	upsertChatNote: (jid: string, note: ChatNoteInput) => Promise<string>

	/**
	 * Fetches the profile of a business.
	 *
	 * @param jid - the business
	 * @returns its address, description, websites, email, category and hours, or `undefined` if the account isn't
	 * a business
	 */
	getBusinessProfile: (jid: string) => Promise<WABusinessProfile | void>

	/**
	 * Changes your business profile. Fields you leave out stay as they are.
	 *
	 * @param args - the fields to change; an empty `websites` list removes the websites
	 * @returns WhatsApp's raw answer
	 */
	updateBussinesProfile: (args: UpdateBussinesProfileProps) => Promise<BinaryNode>

	/** Changes only the supplied business profile fields. Alias of updateBussinesProfile. */
	updateBusinessProfile: (args: UpdateBussinesProfileProps) => Promise<BinaryNode>

	/**
	 * Changes your business cover photo.
	 *
	 * @param photo - the image
	 * @returns the photo's ID; keep it to remove the photo later
	 * @throws `Boom` 500 if WhatsApp doesn't accept the upload
	 */
	updateCoverPhoto: (photo: WAMediaUpload) => Promise<number>

	/**
	 * Removes your business cover photo.
	 *
	 * @param id - the ID {@link WASocketBusiness.updateCoverPhoto | updateCoverPhoto()} returned, as a string
	 * @returns WhatsApp's raw answer
	 */
	removeCoverPhoto: (id: string) => Promise<BinaryNode>

	/** Reads a product from your catalog or another business. Returns undefined for a missing product. */
	getCatalogProduct: (productId: string, jid?: string) => Promise<Product | undefined>

	/** Reads one collection and a page of its products. Defaults to your catalog and 10 products. */
	getCollection: (
		id: string,
		options?: GetCatalogOptions
	) => Promise<{ collection: CatalogCollection; nextPageCursor: string | undefined }>

	/** Creates a named collection of products in your catalog. */
	createCollection: (
		name: string,
		productIds: readonly string[],
		catalogSessionId?: string
	) => Promise<CollectionResult>

	/** Renames a collection or changes which products it contains. */
	updateCollection: (id: string, changes: CollectionUpdate, catalogSessionId?: string) => Promise<CollectionResult>

	/** Removes collections from your catalog. The products remain in the catalog. */
	deleteCollections: (ids: readonly string[], catalogSessionId?: string) => Promise<void>

	/** Moves collections from their current positions to new positions. */
	reorderCollections: (moves: readonly CollectionMove[]) => Promise<void>

	/** Shows a product to customers when visible is true. Pass false to hide it. */
	setProductVisibility: (productId: string, visible: boolean) => Promise<void>

	/** Enables or disables your catalog's shopping cart and returns the setting WhatsApp reports. */
	setCartEnabled: (enabled: boolean) => Promise<boolean>

	/** Checks prices and availability for product IDs in a seller's cart without placing an order. */
	refreshCart: (sellerJid: string, productIds: readonly string[]) => Promise<RefreshedCart>

	/**
	 * Fetches the products in a catalog, one page at a time.
	 *
	 * @param options - whose catalog (yours by default), how many products (10 by default) and the page
	 * @returns the products, and the cursor of the next page if there is one
	 *
	 * @example
	 * ```ts
	 * const { products, nextPageCursor } = await sock.getCatalog({ jid, limit: 20 })
	 * const next = await sock.getCatalog({ jid, limit: 20, cursor: nextPageCursor })
	 * ```
	 */
	getCatalog: (options: GetCatalogOptions) => Promise<{ products: Product[]; nextPageCursor: string | undefined }>

	/**
	 * Fetches the collections in a catalog.
	 *
	 * @param jid - whose catalog; yours by default
	 * @param limit - how many collections, and products in each; 51 by default
	 * @returns the collections, empty if there are none
	 */
	getCollections: (jid?: string, limit?: number) => Promise<{ collections: CatalogCollection[] }>

	/**
	 * Fetches what someone ordered, from the order message they sent.
	 *
	 * @param orderId - the `orderId` of the order message
	 * @param tokenBase64 - its `token`
	 * @param sellerJid - its `sellerJid`; pass it to look the order up the way WhatsApp Web does now
	 * @returns the products and the total
	 */
	getOrderDetails: (orderId: string, tokenBase64: string, sellerJid?: string) => Promise<OrderDetails>

	/**
	 * Adds a product to your catalog.
	 *
	 * @param create - the product; its images are uploaded for you
	 * @returns the new product
	 */
	productCreate: (create: ProductCreate) => Promise<Product>

	/**
	 * Changes a product in your catalog.
	 *
	 * @param productId - the product
	 * @param update - its new details
	 * @returns the changed product
	 */
	productUpdate: (productId: string, update: ProductUpdate) => Promise<Product>

	/**
	 * Deletes products from your catalog.
	 *
	 * @param productIds - the products
	 * @returns how many were deleted
	 */
	productDelete: (productIds: string[]) => Promise<{ deleted: number }>

	/**
	 * Creates, changes or deletes a label.
	 *
	 * @param jid - not used by WhatsApp for labels; pass an empty string
	 * @param labels - the label. Reuse an `id` to change that label, and set `deleted` to delete it
	 * @see https://baileys.wiki/features/labels
	 */
	addLabel: (jid: string, labels: LabelActionBody) => Promise<void>

	/**
	 * Puts a label on a chat.
	 *
	 * @param jid - the chat
	 * @param labelId - the label
	 */
	addChatLabel: (jid: string, labelId: string) => Promise<void>

	/**
	 * Takes a label off a chat.
	 *
	 * @param jid - the chat
	 * @param labelId - the label
	 */
	removeChatLabel: (jid: string, labelId: string) => Promise<void>

	/**
	 * Puts a label on a message.
	 *
	 * @param jid - the chat the message is in
	 * @param messageId - the message
	 * @param labelId - the label
	 */
	addMessageLabel: (jid: string, messageId: string, labelId: string) => Promise<void>

	/**
	 * Takes a label off a message.
	 *
	 * @param jid - the chat the message is in
	 * @param messageId - the message
	 * @param labelId - the label
	 */
	removeMessageLabel: (jid: string, messageId: string, labelId: string) => Promise<void>

	/**
	 * Adds a quick reply, or changes one.
	 *
	 * @param quickReply - the shortcut and its message. Pass the `timestamp` of a quick reply to change it;
	 * without one, a new quick reply is made
	 */
	addOrEditQuickReply: (quickReply: QuickReplyAction) => Promise<void>

	/**
	 * Deletes a quick reply.
	 *
	 * @param timestamp - the quick reply's `timestamp`, which is also its ID
	 */
	removeQuickReply: (timestamp: string) => Promise<void>

	/**
	 * Lists the devices that chats can be assigned to.
	 *
	 * @returns the devices
	 * @see https://baileys.wiki/features/chat-assignment
	 */
	getAgents: () => Promise<BusinessAgent[]>

	/**
	 * Finds who a chat is assigned to.
	 *
	 * @param jid - the chat
	 * @returns the device, or `undefined` if the chat isn't assigned
	 */
	getChatAssignment: (jid: string) => Promise<BusinessAgent | undefined>

	/**
	 * Lists the chats assigned to a device.
	 *
	 * @param agent - the device, or its ID
	 * @returns the chats' JIDs; empty if the device isn't known
	 */
	getAssignedChats: (agent: string | BusinessAgent) => Promise<string[]>

	/**
	 * Assigns a chat to a device.
	 *
	 * @param jid - the chat
	 * @param agent - the device, or its ID
	 */
	assignChat: (jid: string, agent: string | BusinessAgent) => Promise<void>

	/**
	 * Removes a chat's assignment.
	 *
	 * @param jid - the chat
	 */
	unassignChat: (jid: string) => Promise<void>
}
