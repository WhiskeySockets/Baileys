/** Where the answer is in the result of each of WhatsApp's GraphQL queries. */
export enum XWAPaths {
	/** Change a community's owner. */
	xwa2_group_update_users_role = 'xwa2_group_update_users_role',
	/** Create a channel. */
	xwa2_newsletter_create = 'xwa2_newsletter_create',
	/**
	 * Read a channel's followers.
	 *
	 * @deprecated WhatsApp doesn't use it. `newsletterSubscribers()` reads the count from the channel's metadata.
	 */
	xwa2_newsletter_subscribers = 'xwa2_newsletter_subscribers',
	/** Read a channel's views. */
	xwa2_newsletter_view = 'xwa2_newsletter_view',
	/** Read a channel. */
	xwa2_newsletter_metadata = 'xwa2_newsletter',
	/** Count a channel's admins. */
	xwa2_newsletter_admin_count = 'xwa2_newsletter_admin',
	/** Read what you may do as an admin, for all your channels. */
	xwa2_newsletters_admin_capabilities = 'xwa2_newsletters_admin_capabilities',
	/** Change a notification setting of a channel. */
	xwa2_newsletter_update_user_setting = 'xwa2_newsletter_update_user_setting',
	/**
	 * Mute a channel.
	 *
	 * @deprecated Use `xwa2_newsletter_update_user_setting`.
	 */
	xwa2_newsletter_mute_v2 = 'xwa2_newsletter_mute_v2',
	/**
	 * Unmute a channel.
	 *
	 * @deprecated Use `xwa2_newsletter_update_user_setting`.
	 */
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
	xwa2_newsletter_admin_demote = 'xwa2_newsletter_admin_demote',
	/**
	 * Remove an admin from a channel.
	 *
	 * @deprecated Use `xwa2_newsletter_admin_demote`, the request WhatsApp Web sends today.
	 */
	xwa2_newsletter_demote = 'xwa2_newsletter_demote',
	/** Delete a channel. */
	xwa2_newsletter_delete_v2 = 'xwa2_newsletter_delete_v2',
	/** Read whether the account may message new people. */
	xwa2_fetch_account_reachout_timelock = 'xwa2_fetch_account_reachout_timelock',
	/** Read the limit of messages to new chats. */
	xwa2_message_capping_info = 'xwa2_message_capping_info',
	/** Change a setting of a group. */
	xwa2_group_update_property = 'xwa2_group_update_property',
	/** Read a community and its groups. */
	xwa2_group_query_by_id = 'xwa2_group_query_by_id',
	/** Read a catalog. */
	xwa_product_catalog_get_product_catalog = 'xwa_product_catalog_get_product_catalog',
	/** Read a catalog's collections. */
	xwa_product_catalog_get_collections = 'xwa_product_catalog_get_collections'
}

/** The IDs of WhatsApp's GraphQL queries. WhatsApp can change them in new versions of WhatsApp Web. */
export enum QueryIds {
	/** List pending subgroup suggestions. */
	COMMUNITY_SUBGROUP_SUGGESTIONS = '23972005349071865',
	/** Transfer ownership to a community admin. */
	COMMUNITY_TRANSFER_OWNERSHIP = '29643783178598899',
	/** List a community's groups. */
	COMMUNITY_SUBGROUPS = '9935467776504344',
	/** Count members in each subgroup. */
	COMMUNITY_SUBGROUP_COUNTS = '24079399904996141',
	/** Create a channel. */
	NEWSLETTER_CREATE = '25149874324715067',
	/**
	 * Create a channel.
	 *
	 * @deprecated Use `NEWSLETTER_CREATE`, the request WhatsApp Web sends today.
	 */
	CREATE = '8823471724422422',
	/** Change a channel's name, description or picture. */
	UPDATE_METADATA = '24250201037901610',
	/** Read a channel. */
	METADATA = '6563316087068696',
	/**
	 * Lists a channel's open admin invitations, not its followers.
	 *
	 * @deprecated Use `newsletterSubscribers()`, which reads the count from the channel's metadata.
	 */
	SUBSCRIBERS = '9783111038412085',
	/** Follow a channel. */
	FOLLOW = '24404358912487870',
	/** Stop following a channel. */
	UNFOLLOW = '9767147403369991',
	/** Change a notification setting of a channel. */
	NEWSLETTER_USER_SETTING = '31938993655691868',
	/**
	 * Mute a channel.
	 *
	 * @deprecated Use `NEWSLETTER_USER_SETTING`.
	 */
	MUTE = '29766401636284406',
	/**
	 * Unmute a channel.
	 *
	 * @deprecated Use `NEWSLETTER_USER_SETTING`.
	 */
	UNMUTE = '9864994326891137',
	/** Count a channel's admins. */
	NEWSLETTER_ADMIN_INFO = '26278439461859188',
	/**
	 * Count a channel's admins.
	 *
	 * @deprecated Use `NEWSLETTER_ADMIN_INFO`, the request WhatsApp Web sends today.
	 */
	ADMIN_COUNT = '7130823597031706',
	/** Read what you may do as an admin, for all your channels. */
	NEWSLETTERS_ADMIN_CAPABILITIES = '29854140540934001',
	/** Give a channel to another owner. */
	NEWSLETTER_CHANGE_OWNER = '9546742745432473',
	/**
	 * Give a channel to another owner.
	 *
	 * @deprecated Use `NEWSLETTER_CHANGE_OWNER`, the request WhatsApp Web sends today.
	 */
	CHANGE_OWNER = '7341777602580933',
	/** Remove an admin from a channel. */
	NEWSLETTER_DEMOTE = '9880997548630971',
	/**
	 * Remove an admin from a channel.
	 *
	 * @deprecated Use `NEWSLETTER_DEMOTE`, the request WhatsApp Web sends today.
	 */
	DEMOTE = '6551828931592903',
	/** Delete a channel. */
	DELETE = '30062808666639665',
	/** Read whether the account may message new people. */
	REACHOUT_TIMELOCK = '23983697327930364',
	/** Read the limit of messages to new chats. */
	MESSAGE_CAPPING_INFO = '24503548349331633',
	/** Read the limit of new chats. */
	THREAD_CAPPING_INFO = '27910975521856601',
	/** WAWebMexUpdateGroupPropertyJobMutation. */
	GROUP_UPDATE_PROPERTY = '9418211574894172',
	/** WAWebMexGetUsernameJobQuery. */
	USERNAME_GET = '25347099718279209',
	/** WAWebMexSetUsernameJobMutation. */
	USERNAME_SET = '25757341163897635',
	/** WAWebMexUsernameAvailabilityQuery. */
	USERNAME_CHECK = '26122779627399568',
	/** WAWebMexSetUsernameKeyJobMutation. */
	USERNAME_KEY_SET = '9749436995157074',
	/** WAWebQueryCatalogQuery. */
	CATALOG = '29516483177936279',
	/** WAWebQueryProductCollectionsQuery. */
	CATALOG_COLLECTIONS = '29398139243143451',
	/** WAWebBizCatalogManagementFetchCatalogQuery, sent to Facebook's GraphQL API. */
	CATALOG_FETCH_OWN = '9957894520961099',
	/** WAWebBizCatalogManagementFetchCollectionsQuery, sent to Facebook's GraphQL API. */
	CATALOG_COLLECTIONS_FETCH_OWN = '9687699931342731',
	/** WAWebBizCatalogManagementAddProductMutation, sent to Facebook's GraphQL API. */
	CATALOG_ADD_PRODUCT = '24249359867999500',
	/** WAWebBizCatalogManagementEditProductMutation, sent to Facebook's GraphQL API. */
	CATALOG_EDIT_PRODUCT = '9889773371084956',
	/** WAWebBizCatalogManagementDeleteProductMutation, sent to Facebook's GraphQL API. */
	CATALOG_DELETE_PRODUCT = '9376108569185474',
	/** WAWebQueryCatalogProductQuery. */
	CATALOG_PRODUCT = '28846496438335971',
	/** WAWebBizCatalogManagementFetchProductQuery. */
	CATALOG_PRODUCT_FETCH_OWN = '24529100180014015',
	/** WAWebQueryProductSingleCollectionQuery. */
	CATALOG_COLLECTION = '40688642257401415',
	/** WAWebBizCatalogManagementFetchSingleCollectionQuery. */
	CATALOG_COLLECTION_FETCH_OWN = '9547298772047931',
	/** WAWebBizCatalogManagementCreateCollectionMutation. */
	CATALOG_CREATE_COLLECTION = '29361942130088470',
	/** WAWebBizCatalogManagementUpdateCollectionMutation. */
	CATALOG_UPDATE_COLLECTION = '24486970300891371',
	/** WAWebBizCatalogManagementDeleteCollectionsMutation. */
	CATALOG_DELETE_COLLECTIONS = '29970196299234260',
	/** WAWebBizCatalogManagementUpdateCollectionListMutation. */
	CATALOG_REORDER_COLLECTIONS = '9930298893688430',
	/** WAWebBizCatalogManagementUpdateProductVisibilityMutation. */
	CATALOG_PRODUCT_VISIBILITY = '9665162096898581',
	/** WAWebBizCatalogManagementUpdateCommerceSettingsMutation. */
	CATALOG_CART_ENABLED = '9797519763673469',
	/** WAWebBizGraphQLRefreshCartJobQuery. */
	CART_REFRESH = '26249779981350522',
	/** WAWebBizQueryOrderJobQuery, sent to WhatsApp's catalog GraphQL API. */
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
	state: {
		/** The state, for example `'ACTIVE'`. */
		type: string
	}
	/** The channel's name, description, picture and invite code. */
	thread_metadata: {
		/** When the channel was created, in Unix seconds. */
		creation_time: string

		/** The description. */
		description: {
			/** The ID of this version of the description. */
			id: string
			/** The text. */
			text: string
			/** When it was last changed. */
			update_time: string
		} | null

		/** The channel's handle, if it has one. */
		handle: string | null

		/** The code of the invite link. */
		invite: string

		/** The name. */
		name: {
			/** The ID of this version of the name. */
			id: string
			/** The text. */
			text: string
			/** When it was last changed. */
			update_time: string
		}

		/** The picture in full size. */
		picture: {
			/** Where it is on the media server. */
			direct_path: string
			/** The picture's ID. */
			id: string
			/** The size, `'IMAGE'` for the full one. */
			type: string
		} | null

		/** The small picture. */
		preview: {
			/** Where it is on the media server. */
			direct_path: string
			/** The picture's ID. */
			id: string
			/** The size, `'PREVIEW'` for the small one. */
			type: string
		} | null

		/** How many people follow the channel, as a string. */
		subscribers_count: string

		/** Whether WhatsApp verified the channel. */
		verification: 'VERIFIED' | 'UNVERIFIED'
	}
	/** Your role in the channel, and whether you muted it. */
	viewer_metadata: {
		/** Whether you muted the channel. */
		mute?: 'ON' | 'OFF'

		/** Your role in the channel. */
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
		/** A link to the picture. */
		url?: string

		/** Where the picture is on the media server. */
		directPath?: string

		/** The key that decrypts it, when it is encrypted. */
		mediaKey?: string

		/** The picture's ID. */
		id?: string
	}
	/** Whether WhatsApp verified the channel. */
	verification?: 'VERIFIED' | 'UNVERIFIED'
	/** The reactions to a post, and how many people used each. */
	reaction_codes?: {
		/** The emoji. */
		code: string

		/** How many people used it. */
		count: number
	}[]
	/** Whether you muted the channel. */
	mute_state?: 'ON' | 'OFF'
	/** Whether the channel is active. */
	state?: {
		/** The state, for example `'ACTIVE'`. */
		type: string
	}
	/**
	 * WhatsApp's raw reply. `name` and `description` arrive as `{ id, text, update_time }` and
	 * `creation_time` as a string, so read the top-level fields instead.
	 */
	thread_metadata?: {
		/** When the channel was created, in Unix seconds. */
		creation_time?: number

		/** The name. */
		name?: string

		/** The description. */
		description?: string

		/** The channel's handle, if it has one. */
		handle?: string | null

		/** The code of the invite link. */
		invite?: string

		/** The picture in full size. */
		picture?: {
			/** The picture's ID. */
			id: string

			/** Where it is on the media server. */
			direct_path: string

			/** The size, `'IMAGE'` for the full one. */
			type: string
		} | null

		/** The small picture. */
		preview?: {
			/** The picture's ID. */
			id: string

			/** Where it is on the media server. */
			direct_path: string

			/** The size, `'PREVIEW'` for the small one. */
			type: string
		} | null

		/** How many people follow the channel, as a string. */
		subscribers_count?: string

		/** Whether WhatsApp verified the channel. */
		verification?: 'VERIFIED' | 'UNVERIFIED'

		/** The channel's settings. */
		settings?: {
			/** Which reactions followers can use. */
			reaction_codes?: {
				/** The setting, for example `'ALL'` or `'BASIC'`. */
				value: string
			}
		}
	}
	/** Your role in the channel, and whether you muted it. */
	viewer_metadata?: {
		/** Whether you muted the channel. */
		mute?: 'ON' | 'OFF'

		/** Your role in the channel. */
		role?: NewsletterViewRole

		/** Your settings for the channel. */
		settings?: {
			/** The name of the setting. */
			type: string

			/** Its value. */
			value: string
		}[]
	} | null
}
