import type { BinaryNode } from '../../WABinary/types'
import type { BusinessAgent } from '../BusinessAgent'
import type { ChatNoteInput, QuickReply, QuickReplyAction, UpdateBussinesProfileProps } from '../Bussines'
import type { WABusinessProfile } from '../index'
import type { LabelActionBody } from '../Label'
import type { WAMediaUpload } from '../Message'
import type {
	CatalogCollection,
	CollectionMove,
	CollectionResult,
	CollectionUpdate,
	GetCatalogOptions,
	OrderDetails,
	Product,
	ProductCreate,
	ProductUpdate,
	RefreshedCart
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

	/**
	 * Changes only the supplied business profile fields. Alias of updateBussinesProfile.
	 *
	 * @param args - Fields to change.
	 * @returns The raw reply from WhatsApp.
	 */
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

	/**
	 * Reads a product from your catalog or another business.
	 *
	 * @param productId - Product ID.
	 * @param jid - Catalog owner. Defaults to your account.
	 * @returns The product, or undefined if WhatsApp reports it missing.
	 */
	getCatalogProduct: (productId: string, jid?: string) => Promise<Product | undefined>

	/**
	 * Reads one collection and a page of its products. Defaults to your catalog and 10 products.
	 *
	 * @param id - Collection ID.
	 * @param options - Owner, limit and cursor from the previous page.
	 * @returns The collection and the next cursor, if any.
	 */
	getCollection: (
		id: string,
		options?: GetCatalogOptions
	) => Promise<{ collection: CatalogCollection; nextPageCursor: string | undefined }>

	/**
	 * Creates a named collection of products in your catalog.
	 *
	 * @param name - Collection name.
	 * @param productIds - Distinct product IDs to include.
	 * @param catalogSessionId - Catalog session ID, if available.
	 * @returns The new ID and review status.
	 */
	createCollection: (
		name: string,
		productIds: readonly string[],
		catalogSessionId?: string
	) => Promise<CollectionResult>

	/**
	 * Renames a collection or changes which products it contains.
	 *
	 * @param id - Collection ID.
	 * @param changes - New name or products to add and remove.
	 * @param catalogSessionId - Catalog session ID, if available.
	 * @returns The saved ID and review status.
	 */
	updateCollection: (id: string, changes: CollectionUpdate, catalogSessionId?: string) => Promise<CollectionResult>

	/**
	 * Removes collections from your catalog. The products remain in the catalog.
	 *
	 * @param ids - Collection IDs to delete.
	 * @param catalogSessionId - Catalog session ID, if available.
	 */
	deleteCollections: (ids: readonly string[], catalogSessionId?: string) => Promise<void>

	/**
	 * Moves collections from their current positions to new positions.
	 *
	 * @param moves - Collection IDs with their old and new positions.
	 */
	reorderCollections: (moves: readonly CollectionMove[]) => Promise<void>

	/**
	 * Shows a product to customers when visible is true. Pass false to hide it.
	 *
	 * @param productId - Product ID.
	 * @param visible - True to show the product.
	 */
	setProductVisibility: (productId: string, visible: boolean) => Promise<void>

	/**
	 * Enables or disables your shopping cart.
	 *
	 * @param enabled - Whether customers can use the cart.
	 * @returns The setting reported by WhatsApp.
	 */
	setCartEnabled: (enabled: boolean) => Promise<boolean>

	/**
	 * Checks prices and availability for product IDs in a seller's cart without placing an order.
	 *
	 * @param sellerJid - The seller.
	 * @param productIds - Distinct product IDs in the cart.
	 * @returns Prices, availability and any totals returned by WhatsApp.
	 */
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
	 * Replaces the display order of business labels. The device-local Meta AI list is skipped.
	 * Save the last `labels.reorder` event next to your session and build the list from it. The event is not
	 * sent again after a restart, and whatever you leave out is removed. If you never received one, change the
	 * order in the app once: every change sends the full list. This call overwrites
	 * changes already synced before it began without reporting a conflict.
	 *
	 * @param orderedIds - The complete list of distinct numeric label IDs in display order.
	 * @throws Boom 409 if another device changed the order during sync.
	 */
	reorderLabels: (orderedIds: readonly number[]) => Promise<void>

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
	 * Lists the quick replies saved on the account.
	 *
	 * @param options - pass `includeDeleted: true` to also get deleted replies
	 * @returns the quick replies
	 */
	getQuickReplies: (options?: { includeDeleted?: boolean }) => Promise<QuickReply[]>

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
