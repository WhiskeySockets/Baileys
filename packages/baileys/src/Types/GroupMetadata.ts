import type { Contact } from './Contact'
import type { WAMessageAddressingMode } from './Message'

export type GroupParticipant = Contact & {
	isAdmin?: boolean
	isSuperAdmin?: boolean
	admin?: 'admin' | 'superadmin' | null
}

export type ParticipantAction = 'add' | 'remove' | 'promote' | 'demote' | 'modify'

/**
 * Who may send the recent message history to new members.
 * `all_member_share_toggle_on` is a server value WA Web parses but does not set itself.
 */
export type GroupMemberShareHistoryMode = 'admin_share' | 'all_member_share' | 'all_member_share_toggle_on'

export type RequestJoinAction = 'created' | 'revoked' | 'rejected'

export type RequestJoinMethod = 'invite_link' | 'linked_group_join' | 'non_admin_add' | undefined

export interface GroupMetadata {
	id: string
	notify?: string
	/** group uses 'lid' or 'pn' to send messages */
	addressingMode?: WAMessageAddressingMode
	owner: string | undefined
	ownerPn?: string | undefined
	ownerUsername?: string | undefined
	owner_country_code?: string | undefined
	subject: string
	/** group subject owner */
	subjectOwner?: string
	subjectOwnerPn?: string
	subjectOwnerUsername?: string
	/** group subject modification date */
	subjectTime?: number
	creation?: number
	desc?: string
	descOwner?: string
	descOwnerPn?: string
	descOwnerUsername?: string
	descId?: string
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
	participants: GroupParticipant[]
	ephemeralDuration?: number
	inviteCode?: string
	/** the person who added you to group or changed some setting in group */
	author?: string
	authorPn?: string
	authorUsername?: string
}

/** A message reported to group admins, with the members who reported it. */
export interface GroupAdminReport {
	messageId: string
	reporters: { jid: string; timestamp: number }[]
}

export type GroupCreateOptions = {
	/**
	 * Sent as `<member_share_group_history_mode>` inside `<create>`.
	 * WA Web always sends it and defaults to `all_member_share`; Baileys only sends it when set.
	 */
	memberShareGroupHistoryMode?: 'admin_share' | 'all_member_share'
}

export interface WAGroupCreateResponse {
	status: number
	gid?: string
	participants?: [{ [key: string]: {} }]
}

export interface GroupModificationResponse {
	status: number
	participants?: { [key: string]: {} }
}
