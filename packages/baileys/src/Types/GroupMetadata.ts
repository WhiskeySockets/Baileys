import type { Contact } from './Contact'
import type { WAMessageAddressingMode } from './Message'

/** A member of a group. */
export type GroupParticipant = Contact & {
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
	/** group uses 'lid' or 'pn' to send messages */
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
	/** if this group is part of a community, it returns the jid of the community to which it belongs */
	linkedParent?: string
	/** is set when the group only allows admins to change group settings */
	restrict?: boolean
	/** is set when the group only allows admins to write messages */
	announce?: boolean
	/** is set when members may report messages to group admins */
	allowAdminReports?: boolean
	/** is set when the group also allows members to add participants */
	memberAddMode?: boolean
	/** Request approval to join the group */
	joinApprovalMode?: boolean
	/** who may send the recent message history to new members (`<member_share_group_history_mode>`) */
	memberShareGroupHistoryMode?: GroupMemberShareHistoryMode
	/** is set while WhatsApp has suspended the group (`<suspended/>` in the group info) */
	suspended?: boolean
	/** is this a community */
	isCommunity?: boolean
	/** is this the announce of a community */
	isCommunityAnnounce?: boolean
	/** number of group participants */
	size?: number
	// Baileys modified array
	/** The members. */
	participants: GroupParticipant[]
	/** How long messages last, in seconds. Missing when disappearing messages are off. */
	ephemeralDuration?: number
	/** The code of the group's invite link. */
	inviteCode?: string
	/** the person who added you to group or changed some setting in group */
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
	reporters: { jid: string; timestamp: number }[]
}

/** Settings for a new group. */
export type GroupCreateOptions = {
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
