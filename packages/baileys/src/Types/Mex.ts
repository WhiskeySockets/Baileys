/** Where the answer is in the result of each of WhatsApp's GraphQL queries. */
export enum XWAPaths {
	/** Create a channel. */
	xwa2_newsletter_create = 'xwa2_newsletter_create',
	/** Read a channel's followers. */
	xwa2_newsletter_subscribers = 'xwa2_newsletter_subscribers',
	/** Read a channel's views. */
	xwa2_newsletter_view = 'xwa2_newsletter_view',
	/** Read a channel. */
	xwa2_newsletter_metadata = 'xwa2_newsletter',
	/** Count a channel's admins. */
	xwa2_newsletter_admin_count = 'xwa2_newsletter_admin',
	/** Mute a channel. */
	xwa2_newsletter_mute_v2 = 'xwa2_newsletter_mute_v2',
	/** Unmute a channel. */
	xwa2_newsletter_unmute_v2 = 'xwa2_newsletter_unmute_v2',
	/** Follow a channel. Older name. */
	xwa2_newsletter_follow = 'xwa2_newsletter_follow',
	/** Stop following a channel. Older name. */
	xwa2_newsletter_unfollow = 'xwa2_newsletter_unfollow',
	/** Follow a channel. */
	xwa2_newsletter_join_v2 = 'xwa2_newsletter_join_v2',
	/** Stop following a channel. */
	xwa2_newsletter_leave_v2 = 'xwa2_newsletter_leave_v2',
	/** Give a channel to another owner. */
	xwa2_newsletter_change_owner = 'xwa2_newsletter_change_owner',
	/** Remove an admin from a channel. */
	xwa2_newsletter_demote = 'xwa2_newsletter_demote',
	/** Delete a channel. */
	xwa2_newsletter_delete_v2 = 'xwa2_newsletter_delete_v2',
	/** Read whether the account may message new people. */
	xwa2_fetch_account_reachout_timelock = 'xwa2_fetch_account_reachout_timelock',
	/** Read the limit of messages to new chats. */
	xwa2_message_capping_info = 'xwa2_message_capping_info',
	/** Change a setting of a group. */
	xwa2_group_update_property = 'xwa2_group_update_property',
	/** Read a catalog. */
	xwa_product_catalog_get_product_catalog = 'xwa_product_catalog_get_product_catalog',
	/** Read a catalog's collections. */
	xwa_product_catalog_get_collections = 'xwa_product_catalog_get_collections'
}

/** The IDs of WhatsApp's GraphQL queries. WhatsApp can change them in new versions of WhatsApp Web. */
export enum QueryIds {
	/** Create a channel. */
	CREATE = '8823471724422422',
	/** Change a channel's name, description or picture. */
	UPDATE_METADATA = '24250201037901610',
	/** Read a channel. */
	METADATA = '6563316087068696',
	/** Read a channel's followers. */
	SUBSCRIBERS = '9783111038412085',
	/** Follow a channel. */
	FOLLOW = '24404358912487870',
	/** Stop following a channel. */
	UNFOLLOW = '9767147403369991',
	/** Mute a channel. */
	MUTE = '29766401636284406',
	/** Unmute a channel. */
	UNMUTE = '9864994326891137',
	/** Count a channel's admins. */
	ADMIN_COUNT = '7130823597031706',
	/** Give a channel to another owner. */
	CHANGE_OWNER = '7341777602580933',
	/** Remove an admin from a channel. */
	DEMOTE = '6551828931592903',
	/** Delete a channel. */
	DELETE = '30062808666639665',
	/** Read whether the account may message new people. */
	REACHOUT_TIMELOCK = '23983697327930364',
	/** Read the limit of messages to new chats. */
	MESSAGE_CAPPING_INFO = '24503548349331633',
	/** WAWebMexUpdateGroupPropertyJobMutation */
	GROUP_UPDATE_PROPERTY = '9418211574894172',
	/** WAWebMexGetUsernameJobQuery */
	USERNAME_GET = '25347099718279209',
	/** WAWebMexSetUsernameJobMutation */
	USERNAME_SET = '25757341163897635',
	/** WAWebMexUsernameAvailabilityQuery */
	USERNAME_CHECK = '26122779627399568',
	/** WAWebMexSetUsernameKeyJobMutation */
	USERNAME_KEY_SET = '9749436995157074',
	/** WAWebQueryCatalogQuery */
	CATALOG = '29516483177936279',
	/** WAWebQueryProductCollectionsQuery */
	CATALOG_COLLECTIONS = '29398139243143451',
	/** WAWebBizCatalogManagementFetchCatalogQuery, sent to Facebook's GraphQL API */
	CATALOG_FETCH_OWN = '9957894520961099',
	/** WAWebBizCatalogManagementFetchCollectionsQuery, sent to Facebook's GraphQL API */
	CATALOG_COLLECTIONS_FETCH_OWN = '9687699931342731',
	/** WAWebBizCatalogManagementAddProductMutation, sent to Facebook's GraphQL API */
	CATALOG_ADD_PRODUCT = '24249359867999500',
	/** WAWebBizCatalogManagementEditProductMutation, sent to Facebook's GraphQL API */
	CATALOG_EDIT_PRODUCT = '9889773371084956',
	/** WAWebBizCatalogManagementDeleteProductMutation, sent to Facebook's GraphQL API */
	CATALOG_DELETE_PRODUCT = '9376108569185474',
	/** WAWebBizQueryOrderJobQuery, sent to WhatsApp's catalog GraphQL API */
	ORDER_GET = '40795156080097952'
}
/** What to change about a channel with `newsletterUpdate()`. */
export type NewsletterUpdate = {
	/** The new name. */
	name?: string
	/** The new description. */
	description?: string
	/** The new picture as base64 JPEG. An empty string removes it. */
	picture?: string
}
/** WhatsApp's raw answer to a new channel. */
export interface NewsletterCreateResponse {
	/** The channel's JID. */
	id: string
	/** Whether the channel is active. */
	state: { type: string }
	/** The channel's name, description, picture and invite code. */
	thread_metadata: {
		creation_time: string
		description: { id: string; text: string; update_time: string } | null
		handle: string | null
		invite: string
		name: { id: string; text: string; update_time: string }
		picture: { direct_path: string; id: string; type: string } | null
		preview: { direct_path: string; id: string; type: string } | null
		subscribers_count: string
		verification: 'VERIFIED' | 'UNVERIFIED'
	}
	/** Your role in the channel, and whether you muted it. */
	viewer_metadata: {
		mute?: 'ON' | 'OFF'
		role: NewsletterViewRole
	}
}
/** Your role in a channel. `'GUEST'` means you don't follow it. */
export type NewsletterViewRole = 'ADMIN' | 'GUEST' | 'OWNER' | 'SUBSCRIBER'
/**
 * Everything about a channel.
 *
 * @see https://baileys.wiki/features/newsletters
 */
export interface NewsletterMetadata {
	/** The channel's JID. */
	id: string
	/** The channel's owner, when WhatsApp gives it. */
	owner?: string
	/** The channel's name. */
	name: string
	/** The channel's description. */
	description?: string
	/** The code of the channel's invite link. */
	invite?: string
	/** When the channel was created, in Unix seconds. */
	creation_time?: number
	/** How many people follow it. */
	subscribers?: number
	/** The channel's picture. */
	picture?: {
		url?: string
		directPath?: string
		mediaKey?: string
		id?: string
	}
	/** Whether WhatsApp verified the channel. */
	verification?: 'VERIFIED' | 'UNVERIFIED'
	/** The reactions to a post, and how many people used each. */
	reaction_codes?: {
		code: string
		count: number
	}[]
	/** Whether you muted the channel. */
	mute_state?: 'ON' | 'OFF'
	/** Whether the channel is active. */
	state?: {
		type: string
	}
	/**
	 * WhatsApp's raw reply. `name` and `description` arrive as `{ id, text, update_time }` and
	 * `creation_time` as a string, so read the top-level fields instead.
	 */
	thread_metadata?: {
		creation_time?: number
		name?: string
		description?: string
		handle?: string | null
		invite?: string
		picture?: {
			id: string
			direct_path: string
			type: string
		} | null
		preview?: {
			id: string
			direct_path: string
			type: string
		} | null
		subscribers_count?: string
		verification?: 'VERIFIED' | 'UNVERIFIED'
		settings?: {
			reaction_codes?: {
				value: string
			}
		}
	}
	/** Your role in the channel, and whether you muted it. */
	viewer_metadata?: {
		mute?: 'ON' | 'OFF'
		role?: NewsletterViewRole
		settings?: {
			type: string
			value: string
		}[]
	} | null
}
