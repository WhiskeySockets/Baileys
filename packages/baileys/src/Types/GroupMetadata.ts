import type { proto } from 'protococktail'
import type { Contact } from './Contact'
import type { WAMessageAddressingMode } from './Message'

/** A member of a group. */
export type GroupParticipant = Contact & {
	/** True on a legacy private-invite add event that still requires approval. */
	joinRequestPending?: boolean
	/** Error code for a failed addition when creating the group. */
	error?: string
	/** When this member joined, in Unix seconds. */
	joinTime?: number
	/** WhatsApp's history sharing state for this member. */
	historySentState?: string
	/**
	 * How this member joined, or why they were removed, if WhatsApp says so. Joins: `'invite'` (invite link), `'accept'`
	 * (accepted a private invite), `'linked_group_join'` (through the community), and `'auto_add'`, `'invite_auto_add'`,
	 * `'general_chat_auto_add'`, `'default_sub_group_admin_add'` or `'default_sub_group_promote'` (added by WhatsApp).
	 */
	reason?: string
	/** Whether the member is an admin. Not always filled: use `admin`. */
	isAdmin?: boolean
	/** Whether the member created the group. Not always filled: use `admin`. */
	isSuperAdmin?: boolean
	/** `'admin'` for an admin, `'superadmin'` for the creator, and `null` for everyone else. */
	admin?: 'admin' | 'superadmin' | null
}

/** What happened to members of a group. `'modify'` means someone changed their number. */
export type ParticipantAction = 'add' | 'remove' | 'promote' | 'demote' | 'modify'

/**
 * Who may send the recent message history to new members.
 * `all_member_share_toggle_on` is a server value WA Web parses but does not set itself.
 */
export type GroupMemberShareHistoryMode = 'admin_share' | 'all_member_share' | 'all_member_share_toggle_on'

/** What happened to a request to join a group. */
export type RequestJoinAction = 'created' | 'revoked' | 'rejected'

/** How someone asked to join a group. */
export type RequestJoinMethod = 'invite_link' | 'linked_group_join' | 'non_admin_add' | undefined

/**
 * Everything about a group: its name, settings and members.
 *
 * @see https://baileys.wiki/features/groups
 */
export interface GroupMetadata {
	/** The group's JID. */
	id: string
	/** The name to show in notifications. */
	notify?: string
	/** Whether the group's messages use LIDs or phone numbers. */
	addressingMode?: WAMessageAddressingMode
	/** Who created the group. */
	owner: string | undefined
	/** The creator's phone number JID. */
	ownerPn?: string | undefined
	/** The creator's username. */
	ownerUsername?: string | undefined
	/** The creator's country. */
	owner_country_code?: string | undefined
	/** The group's name. */
	subject: string
	/** Who last changed the name. */
	subjectOwner?: string
	/** The phone number JID of who last changed the name. */
	subjectOwnerPn?: string
	/** The username of who last changed the name. */
	subjectOwnerUsername?: string
	/** When the name was last changed, in Unix seconds. */
	subjectTime?: number
	/** When the group was created, in Unix seconds. */
	creation?: number
	/** The group's description. */
	desc?: string
	/** Who last changed the description. */
	descOwner?: string
	/** The phone number JID of who last changed the description. */
	descOwnerPn?: string
	/** The username of who last changed the description. */
	descOwnerUsername?: string
	/** The ID of this version of the description. */
	descId?: string
	/** When the description was last changed, in Unix seconds. */
	descTime?: number
	/** The community this group belongs to. */
	linkedParent?: string
	/** Name of the parent community shown on an invitation. */
	linkedParentSubject?: string
	/** Whether this account already has a pending request in the invitation preview. */
	joinRequestPending?: boolean
	/** Only admins can change the group's name, picture and settings. */
	restrict?: boolean
	/** Only admins can send messages. */
	announce?: boolean
	/** Members can report messages to the admins. */
	allowAdminReports?: boolean
	/** Members can add people too, not only admins. */
	memberAddMode?: boolean
	/** Who may share the group invite link. */
	memberLinkMode?: GroupMemberLinkMode
	/** Whether frequently forwarded messages are blocked. */
	noFrequentlyForwarded?: boolean
	/** In a community, whether members can add groups directly. When off, they can only suggest them. */
	allowNonAdminSubGroupCreation?: boolean
	/** Whether this subgroup is hidden. */
	hiddenGroup?: boolean
	/** Whether the group safety check is enabled. */
	groupSafetyCheck?: boolean
	/** Whether this is the general chat of a community. */
	isGeneralChat?: boolean
	/** Whether automatic additions to general chat are disabled. */
	autoAddDisabled?: boolean
	/** Temporary invitation restriction. Null when the restriction is lifted. */
	growthLock?: {
		/** Kind of restriction. */
		type: string
		/** Expiration in Unix seconds. */
		expiration: number
	} | null
	/** The threshold WhatsApp supplied when restricting group edits. */
	restrictThreshold?: string
	/** The trigger for the disappearing message setting. */
	ephemeralTrigger?: number
	/** Server time of a group property notification in Unix seconds. */
	propertyUpdateTime?: number
	/** How the approval policy change was triggered. */
	joinApprovalTrigger?: string
	/** An admin has to approve people who want to join. */
	joinApprovalMode?: boolean
	/** Who may send the recent message history to new members (`<member_share_group_history_mode>`). */
	memberShareGroupHistoryMode?: GroupMemberShareHistoryMode
	/** WhatsApp has suspended the group. */
	suspended?: boolean
	/** Subgroup count from a community invitation. */
	subgroupCount?: number
	/** Whether subgroups require approval by default. */
	defaultJoinApproval?: boolean
	/** Whether the server indicated incomplete participant details. */
	missingParticipantIdentification?: boolean
	/** Whether the preview includes group join context. */
	groupJoinContext?: boolean
	/** Whether this is a community. */
	isCommunity?: boolean
	/** Whether this is the announcement group of a community. */
	isCommunityAnnounce?: boolean
	/** How many members the group has. */
	size?: number
	// Baileys modified array
	/** The members. */
	participants: GroupParticipant[]
	/** How long messages last, in seconds. Missing when disappearing messages are off. */
	ephemeralDuration?: number
	/** The code of the group's invite link. */
	inviteCode?: string
	/** Who added you to the group or changed it. Only set in events. */
	author?: string
	/** The phone number JID of `author`. */
	authorPn?: string
	/** The username of `author`. */
	authorUsername?: string
}

/** A message reported to group admins, with the members who reported it. */
export interface GroupAdminReport {
	/** The ID of the message. */
	messageId: string
	/** Who reported it, and when, in Unix seconds. */
	reporters: {
		/** Who reported it. */
		jid: string
		/** When, in Unix seconds. */
		timestamp: number
	}[]
}

/** Settings sent along with your own label in a group. */
export type MemberLabelOptions = {
	/**
	 * Show the "Admin" badge next to your name on your messages, if you are an admin. Every label change sets it again,
	 * so leaving it out turns the badge off. WhatsApp Web ignores it.
	 */
	showAdminBadge?: boolean
}

/** Settings for a new group. */
export type GroupCreateOptions = {
	/** Initial description. */
	description?: string
	/** Limit editing the group settings to admins. */
	restrict?: boolean
	/** Limit sending messages to admins. */
	announce?: boolean
	/** Require approval before admitting new members. */
	joinApprovalMode?: boolean
	/** Lifetime of disappearing messages in seconds. */
	ephemeralDuration?: number
	/** Who can add members. */
	memberAddMode?: 'admin_add' | 'all_member_add'
	/** Who can share invite links. */
	memberLinkMode?: GroupMemberLinkMode
	/**
	 * Sent as `<member_share_group_history_mode>` inside `<create>`.
	 * WA Web always sends it and defaults to `all_member_share`; Baileys only sends it when set.
	 */
	memberShareGroupHistoryMode?: 'admin_share' | 'all_member_share'
}

/**
 * WhatsApp's old answer to creating a group. Baileys doesn't use it: `groupCreate()` returns {@link
 * GroupMetadata}.
 */
export interface WAGroupCreateResponse {
	/** The status code. */
	status: number
	/** The new group's JID. */
	gid?: string
	/** The result for each member. */
	participants?: [{ [key: string]: {} }]
}

/** WhatsApp's old answer to changing a group. Baileys doesn't use it. */
export interface GroupModificationResponse {
	/** The status code. */
	status: number
	/** The result for each member. */
	participants?: { [key: string]: {} }
}

/** Whether WhatsApp admitted this account or sent a request to the admins. */
export type GroupJoinResult = {
	/** The group the invite points to. */
	jid: string
	/** Pending requests still need approval. */
	outcome: 'joined' | 'pending'
}

/** A pending application and the person who submitted it. */
export interface GroupMembershipRequest {
	/** The applicant's JID. */
	jid: string
	/** The applicant's phone number JID. */
	phoneNumber?: string
	/** The applicant's username. */
	username?: string
	/** Who submitted the application. May be the applicant. */
	addedBy: string
	/** Phone number JID of the person who submitted it. */
	addedByPn?: string
	/** Username of the person who submitted it. */
	addedByUsername?: string
	/** Parent community for a linked group. */
	parentGroupJid?: string
	/** How the request was made. */
	method: RequestJoinMethod
	/** When the request was made, in Unix seconds. */
	requestTime: number
}

/** Results of one group metadata query, separated by what WhatsApp returned. */
export interface GroupBatchMetadataResult {
	/** Complete metadata by group JID. */
	groups: Record<string, GroupMetadata>
	/** Groups that returned an error. */
	errors: {
		/** Group JID. */
		jid: string
		/** Server error code. */
		status: string
	}[]
	/** Groups returned without the full participant list. */
	truncated: {
		/** Group JID. */
		jid: string
		/** Reported participant count. */
		size: number
	}[]
	/** Requested JIDs missing from the response. */
	missing: string[]
}

/** Who can share a group's invite link. */
export type GroupMemberLinkMode = 'all_member_link' | 'admin_link'

/** Credentials for previewing a group's picture before joining. */
export type GroupInvitePictureSource =
	| {
			/** Group JID from the link preview. */
			jid: string
			/** Code at the end of the shared link. */
			code: string
	  }
	| {
			/** The private invitation message. */
			invite: proto.Message.IGroupInviteMessage
			/** JID of the person who sent the invitation. */
			inviter: string
	  }
