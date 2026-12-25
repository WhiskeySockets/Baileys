import type { proto } from 'protococktail'
import type { BinaryNode } from '../../WABinary/types'
import type {
	GroupAdminReport,
	GroupBatchMetadataResult,
	GroupCreateOptions,
	GroupInvitePictureSource,
	GroupJoinResult,
	GroupMemberLinkMode,
	GroupMembershipRequest,
	GroupMetadata,
	MemberLabelOptions,
	ParticipantAction
} from '../GroupMetadata'
import type { WAMessageKey } from '../Message'

/** What happened to one person in a group or community request. */
export type JoinRequestResult = {
	/** `'200'` when it worked, otherwise WhatsApp's error code. */
	status: string
	/** The person's JID. */
	jid: string | undefined
}

/** What happened to one person when adding, removing, promoting or demoting. */
export type ParticipantUpdateResult = JoinRequestResult & {
	/** The person's phone number JID, when `jid` is a LID. */
	phoneNumber?: string
	/** Whether adding the member requires a private invite or admin approval. */
	addOutcome?: 'invite_required' | 'pending'
	/** Error returned on the membership request itself. */
	requestError?: string
	/** The raw answer. For a `403` add, it can carry an invite to send instead. */
	content: BinaryNode
}

/** Someone waiting to join: their `jid`, `request_method`, `request_time` and other raw attributes. */
export type JoinRequest = { [key: string]: string }

/**
 * Who can send messages, or edit the group info:
 * - `announcement`: only admins send messages
 * - `not_announcement`: everyone sends messages
 * - `locked`: only admins edit the group info
 * - `unlocked`: everyone edits the group info
 */
export type GroupSetting = 'announcement' | 'not_announcement' | 'locked' | 'unlocked'

/**
 * Creating and managing groups.
 *
 * Every method throws a `Boom` with WhatsApp's error code when it refuses the request, for example 403
 * when you aren't an admin.
 *
 * @see https://baileys.wiki/features/groups
 */
export type WASocketGroups = {
	/**
	 * Choose who can share the invite link, independently of adding members.
	 *
	 * @param jid - the group
	 * @param mode - allow every member or only admins to share links
	 */
	groupMemberLinkMode: (jid: string, mode: GroupMemberLinkMode) => Promise<void>
	/**
	 * Block or allow frequently forwarded messages.
	 *
	 * @param jid - the group
	 * @param enabled - block frequently forwarded messages when true
	 */
	groupRestrictForwarded: (jid: string, enabled: boolean) => Promise<void>
	/**
	 * Allow or prevent members from proposing new subgroups.
	 *
	 * @param jid - the community
	 * @param enabled - allow suggestions when true
	 */
	communityAllowGroupSuggestions: (jid: string, enabled: boolean) => Promise<void>

	/**
	 * Join by link and distinguish admission from a pending request.
	 *
	 * @param code - the code at the end of the invitation link
	 * @returns the group JID and admission outcome
	 */
	groupJoinByCode: (code: string) => Promise<GroupJoinResult>
	/**
	 * Accept a private invitation. Only confirmed admission produces a local add message.
	 *
	 * @param invite - the private group invitation
	 * @param key - the message key or the inviter’s JID
	 * @returns the group JID and admission outcome
	 */
	groupJoinByInvite: (invite: proto.Message.IGroupInviteMessage, key: string | WAMessageKey) => Promise<GroupJoinResult>
	/**
	 * Look up a group picture using a link or a private invitation without joining.
	 *
	 * @param source - the invitation and its group or sender
	 * @param type - preview or full image
	 * @returns the picture URL when available
	 */
	groupInvitePicture: (source: GroupInvitePictureSource, type?: 'preview' | 'image') => Promise<string | undefined>

	/**
	 * Preview a private invitation without joining. An expired invitation can return status 410.
	 *
	 * @param invite - the private group invitation
	 * @param inviter - the JID of the person who sent it
	 * @returns the group metadata
	 */
	groupGetInviteInfoV4: (invite: proto.Message.IGroupInviteMessage, inviter: string) => Promise<GroupMetadata>
	/**
	 * List pending applications with the applicant and the person who submitted each one.
	 *
	 * @param jid - the group
	 * @returns the pending applications
	 */
	groupMembershipRequests: (jid: string) => Promise<GroupMembershipRequest[]>
	/**
	 * Withdraw applications and return the status for each applicant.
	 *
	 * @param jid - the group
	 * @param participants - the applicants to withdraw
	 * @returns the server status for each applicant
	 */
	groupCancelMembershipRequests: (
		jid: string,
		participants: string[]
	) => Promise<{ jid: string; status: string; phoneNumber?: string; username?: string }[]>

	/**
	 * Fetches a group's info and members from WhatsApp. Cache the answer: asking before every message
	 * is slow and can get you rate-limited.
	 *
	 * @param jid - the group
	 * @returns the group's name, settings and members
	 *
	 * @example
	 * ```ts
	 * const { subject, participants } = await sock.groupMetadata('120363000000000000@g.us')
	 * ```
	 */
	groupMetadata: (jid: string) => Promise<GroupMetadata>

	/**
	 * Fetch selected groups together. Reports omitted, failed and truncated groups separately.
	 *
	 * @param jids - up to 10,000 group JIDs
	 * @returns complete metadata and separate lists of failed, truncated and missing groups
	 */
	groupMetadataBatch: (jids: string[]) => Promise<GroupBatchMetadataResult>

	/**
	 * Fetches every group you are in. Also emits them in `groups.update`.
	 *
	 * @returns the groups, by JID
	 */
	groupFetchAllParticipating: () => Promise<{ [jid: string]: GroupMetadata }>

	/**
	 * Creates a group. You become its owner.
	 *
	 * @param subject - the group's name
	 * @param participants - the people to add
	 * @param options - initial description, permissions and disappearing message duration
	 * @returns the new group
	 *
	 * @example
	 * ```ts
	 * const group = await sock.groupCreate('Book club', ['15551234567@s.whatsapp.net'])
	 * await sock.sendMessage(group.id, { text: 'Welcome!' })
	 * ```
	 */
	groupCreate: (subject: string, participants: string[], options?: GroupCreateOptions) => Promise<GroupMetadata>

	/**
	 * Leaves a group.
	 *
	 * @param id - the group
	 */
	groupLeave: (id: string) => Promise<void>

	/**
	 * Renames a group.
	 *
	 * @param jid - the group
	 * @param subject - the new name
	 */
	groupUpdateSubject: (jid: string, subject: string) => Promise<void>

	/**
	 * Changes a group's description.
	 *
	 * @param jid - the group
	 * @param description - the new description; leave it out to remove the current one
	 */
	groupUpdateDescription: (jid: string, description?: string) => Promise<void>

	/**
	 * Adds, removes, promotes or demotes members.
	 *
	 * @param jid - the group
	 * @param participants - the people to change
	 * @param action - what to do with them
	 * @returns one result per person. Check each `status`: the call succeeds even if some people fail, for
	 * example `'403'` for someone whose privacy settings don't let you add them
	 *
	 * @example
	 * ```ts
	 * const results = await sock.groupParticipantsUpdate(groupJid, [userJid], 'add')
	 * const failed = results.filter(({ status }) => status !== '200')
	 * ```
	 */
	groupParticipantsUpdate: (
		jid: string,
		participants: string[],
		action: ParticipantAction
	) => Promise<ParticipantUpdateResult[]>

	/**
	 * Lists the people waiting for an admin to let them in.
	 *
	 * @param jid - the group
	 * @returns the pending requests
	 */
	groupRequestParticipantsList: (jid: string) => Promise<JoinRequest[]>

	/**
	 * Accepts or refuses people waiting to join.
	 *
	 * @param jid - the group
	 * @param participants - the people to answer
	 * @param action - `'approve'` or `'reject'`
	 * @returns one result per person
	 */
	groupRequestParticipantsUpdate: (
		jid: string,
		participants: string[],
		action: 'approve' | 'reject'
	) => Promise<JoinRequestResult[]>

	/**
	 * Gets the code of the group's invite link. The link is `https://chat.whatsapp.com/` plus the code.
	 *
	 * @param jid - the group
	 * @returns the code
	 */
	groupInviteCode: (jid: string) => Promise<string | undefined>

	/**
	 * Replaces the group's invite link. The old link stops working.
	 *
	 * @param jid - the group
	 * @returns the new code
	 */
	groupRevokeInvite: (jid: string) => Promise<string | undefined>

	/**
	 * Joins a group with an invite link.
	 *
	 * @param code - the code at the end of the link, not the whole link
	 * @returns the group's JID. If the group approves new members, you aren't in it until an admin accepts
	 */
	groupAcceptInvite: (code: string) => Promise<string | undefined>

	/**
	 * Looks up a group from its invite link, without joining.
	 *
	 * @param code - the code at the end of the link
	 * @returns the group's info; WhatsApp may leave out some members
	 */
	groupGetInviteInfo: (code: string) => Promise<GroupMetadata>

	/**
	 * Joins a group with an invite message someone sent you. Updates that message so it shows as used.
	 *
	 * @param key - the key of the invite message, or the JID of the person who sent it
	 * @param inviteMessage - the `groupInviteMessage` in it
	 * @returns the group's JID
	 */
	groupAcceptInviteV4: (
		key: string | WAMessageKey,
		inviteMessage: proto.Message.IGroupInviteMessage
	) => Promise<string | undefined>

	/**
	 * Cancels an invite message you sent to someone.
	 *
	 * @param groupJid - the group
	 * @param invitedJid - the person you invited
	 * @returns whether it was cancelled
	 */
	groupRevokeInviteV4: (groupJid: string, invitedJid: string) => Promise<boolean>

	/**
	 * Sets how long messages stay in the group.
	 *
	 * @param jid - the group
	 * @param ephemeralExpiration - in seconds, for example `86400` for a day; `0` turns it off
	 */
	groupToggleEphemeral: (jid: string, ephemeralExpiration: number) => Promise<void>

	/**
	 * Sets who can send messages or edit the group info.
	 *
	 * @param jid - the group
	 * @param setting - the setting to turn on; see {@link GroupSetting}
	 */
	groupSettingUpdate: (jid: string, setting: GroupSetting) => Promise<void>

	/**
	 * Sets who can add members.
	 *
	 * @param jid - the group
	 * @param mode - `'admin_add'` for admins only, `'all_member_add'` for everyone
	 */
	groupMemberAddMode: (jid: string, mode: 'admin_add' | 'all_member_add') => Promise<void>

	/**
	 * Sets whether an admin must accept new members.
	 *
	 * @param jid - the group
	 * @param mode - `'on'` to require it
	 */
	groupJoinApprovalMode: (jid: string, mode: 'on' | 'off') => Promise<void>

	/**
	 * Sets who can send the message history to new members.
	 *
	 * @param jid - the group
	 * @param mode - `'admin_share'` for admins only, `'all_member_share'` for everyone
	 */
	groupMemberShareHistoryMode: (jid: string, mode: 'admin_share' | 'all_member_share') => Promise<void>

	/**
	 * Sets whether members can report messages to the admins.
	 *
	 * @param jid - the group
	 * @param allow - `true` to let them
	 */
	groupAllowAdminReports: (jid: string, allow: boolean) => Promise<void>

	/**
	 * Lists the messages members reported to the admins.
	 *
	 * @param jid - the group
	 * @returns the reported messages and who reported them
	 */
	groupFetchAdminReports: (jid: string) => Promise<GroupAdminReport[]>

	/**
	 * Reports a message to the group's admins.
	 *
	 * @param jid - the group
	 * @param messageId - the ID of the message
	 */
	groupReportMessageToAdmins: (jid: string, messageId: string) => Promise<void>

	/**
	 * Sets your own label in a group, the short text shown next to your name.
	 *
	 * @param jid - the group
	 * @param memberLabel - the label, cut to 30 characters; an empty string removes it
	 * @param options - `showAdminBadge` shows the "Admin" badge next to your name
	 * @returns the ID of the message that announced it
	 */
	updateMemberLabel: (jid: string, memberLabel: string, options?: MemberLabelOptions) => Promise<string>
}
