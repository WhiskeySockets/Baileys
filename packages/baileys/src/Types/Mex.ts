export enum XWAPaths {
	xwa2_newsletter_create = 'xwa2_newsletter_create',
	xwa2_newsletter_subscribers = 'xwa2_newsletter_subscribers',
	xwa2_newsletter_view = 'xwa2_newsletter_view',
	xwa2_newsletter_metadata = 'xwa2_newsletter',
	xwa2_newsletter_admin_count = 'xwa2_newsletter_admin',
	xwa2_newsletter_mute_v2 = 'xwa2_newsletter_mute_v2',
	xwa2_newsletter_unmute_v2 = 'xwa2_newsletter_unmute_v2',
	xwa2_newsletter_follow = 'xwa2_newsletter_follow',
	xwa2_newsletter_unfollow = 'xwa2_newsletter_unfollow',
	xwa2_newsletter_join_v2 = 'xwa2_newsletter_join_v2',
	xwa2_newsletter_leave_v2 = 'xwa2_newsletter_leave_v2',
	xwa2_newsletter_change_owner = 'xwa2_newsletter_change_owner',
	xwa2_newsletter_demote = 'xwa2_newsletter_demote',
	xwa2_newsletter_delete_v2 = 'xwa2_newsletter_delete_v2',
	xwa2_fetch_account_reachout_timelock = 'xwa2_fetch_account_reachout_timelock',
	xwa2_message_capping_info = 'xwa2_message_capping_info',
	xwa2_group_update_property = 'xwa2_group_update_property',
	xwa_product_catalog_get_product_catalog = 'xwa_product_catalog_get_product_catalog',
	xwa_product_catalog_get_collections = 'xwa_product_catalog_get_collections'
}

export enum QueryIds {
	CREATE = '8823471724422422',
	UPDATE_METADATA = '24250201037901610',
	METADATA = '6563316087068696',
	SUBSCRIBERS = '9783111038412085',
	FOLLOW = '24404358912487870',
	UNFOLLOW = '9767147403369991',
	MUTE = '29766401636284406',
	UNMUTE = '9864994326891137',
	ADMIN_COUNT = '7130823597031706',
	CHANGE_OWNER = '7341777602580933',
	DEMOTE = '6551828931592903',
	DELETE = '30062808666639665',
	REACHOUT_TIMELOCK = '23983697327930364',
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
export type NewsletterUpdate = {
	name?: string
	description?: string
	picture?: string
}
export interface NewsletterCreateResponse {
	id: string
	state: { type: string }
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
	viewer_metadata: {
		mute?: 'ON' | 'OFF'
		role: NewsletterViewRole
	}
}
export type NewsletterViewRole = 'ADMIN' | 'GUEST' | 'OWNER' | 'SUBSCRIBER'
export interface NewsletterMetadata {
	id: string
	owner?: string
	name: string
	description?: string
	invite?: string
	creation_time?: number
	subscribers?: number
	picture?: {
		url?: string
		directPath?: string
		mediaKey?: string
		id?: string
	}
	verification?: 'VERIFIED' | 'UNVERIFIED'
	reaction_codes?: {
		code: string
		count: number
	}[]
	mute_state?: 'ON' | 'OFF'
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
	viewer_metadata?: {
		mute?: 'ON' | 'OFF'
		role?: NewsletterViewRole
		settings?: {
			type: string
			value: string
		}[]
	} | null
}
