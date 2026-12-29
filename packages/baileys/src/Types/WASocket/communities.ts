import type { proto } from 'protococktail'
import type { GroupMetadata, ParticipantAction } from '../GroupMetadata'
import type { WAMessageKey } from '../Message'
import type { GroupSetting, JoinRequest, JoinRequestResult, ParticipantUpdateResult } from './groups'

/** A group visible in the community directory. */
export type CommunitySubgroup = {
	/** The group's JID. */
	id: string
	/** The community's JID. */
	parentGroupId: string
	/** The group's name. */
	subject: string
	/** When the name was set, in Unix seconds. */
	subjectTime: number
	/** Whether this is the announcements group. */
	defaultSubgroup: boolean
	/** Whether this is the general chat. */
	generalSubgroup: boolean
	/** Whether the group is hidden. */
	hiddenSubgroup: boolean
	/** Whether admins must approve requests to join. */
	membershipApprovalMode: boolean
	/** Whether a request to join is pending. */
	membershipApprovalRequest: boolean
}

/** The current size of one subgroup. */
export type CommunitySubgroupCount = {
	/** The subgroup's JID. */
	id: string
	/** How many people are in it. */
	participantCount: number
}

/** Subgroup details you can inspect before joining. */
export type CommunityGroupInfo = GroupMetadata & {
	/** Whether a request to join is pending. */
	membershipApprovalRequest: boolean
	/** Whether an admin request is required. */
	adminRequestRequired: boolean
	/** Whether the group is hidden. */
	hiddenSubgroup: boolean
}

/** The server's response to a subgroup join. */
export type CommunityJoinResult = {
	/** The subgroup you asked to join. */
	jid: string
	/** A pending request does not grant membership. */
	outcome: 'joined' | 'pending'
}

/** A proposal for a new group in a community. */
export type CommunityGroupProposal = {
	/** The proposed name. */
	subject: string
	/** The proposed description. */
	description?: string
	/** Allow only admins to edit group info. */
	restrict?: boolean
	/** Allow only admins to send messages. */
	announce?: boolean
	/** Require approval to join. Defaults to true. */
	joinApprovalMode?: boolean
	/** Who can add members. Defaults to everyone. */
	memberAddMode?: 'admin_add' | 'all_member_add'
	/** Who can share recent history. Defaults to admins. */
	memberShareGroupHistoryMode?: 'admin_share' | 'all_member_share'
}

/** A pending suggestion and the member who proposed it. */
export type CommunitySubgroupSuggestion = {
	/** The suggested group's JID. */
	id: string
	/** The community's JID. */
	parentGroupId: string
	/** The proposed name. */
	subject: string
	/** The description, if accepted by WhatsApp. */
	desc?: string
	/** The proposer's JID. */
	owner: string
	/** When the suggestion was made, in Unix seconds. */
	creation: number
	/** Whether the group already exists. */
	isExistingGroup: boolean
	/** Current membership, if supplied. */
	participantCount?: number
	/** Whether the group is hidden, if supplied. */
	hiddenSubgroup?: boolean
}

/** Identifies a proposal for review. Pass the suggestion itself or just these fields. */
export type CommunitySuggestionTarget = {
	/** The suggested group's JID. */
	id: string
	/** The proposer's JID. Required to approve or reject. */
	owner?: string
}

/** The outcome for one suggestion. */
export type CommunitySuggestionResult = CommunitySuggestionTarget & {
	/** `200` on success, WhatsApp's error code, or `unknown` when its reply left this suggestion out. */
	status: string
}

/** A group in a community. */
export type LinkedGroup = {
	/** The group's JID. */
	id: string | undefined
	/** The group's name. */
	subject: string
	/** When it was created, in Unix seconds. */
	creation: number | undefined
	/** Who created it. */
	owner: string | undefined
	/** How many members it has. */
	size: number | undefined
}

/** A community and the groups in it. */
export type CommunityLinkedGroups = {
	/** The community's JID. */
	communityJid: string
	/** Whether the JID you asked about was the community itself, not one of its groups. */
	isCommunity: boolean
	/** The groups in the community. */
	linkedGroups: LinkedGroup[]
}

/**
 * Creating and managing communities. Most methods work like their `group…` counterparts.
 *
 * Every method throws a `Boom` with WhatsApp's error code when it refuses the request.
 *
 * @see https://baileys.wiki/features/communities
 */
export type WASocketCommunities = {
	/**
	 * Sets whether members can add groups directly or need admin approval.
	 *
	 * @param parent - the community JID
	 * @param allowed - true for direct creation or false to require proposals
	 */
	communityAllowMemberGroupCreation: (parent: string, allowed: boolean) => Promise<void>

	/**
	 * Lists pending suggestions, including who made each one.
	 *
	 * @param parent - the community JID
	 * @param hint - a subgroup you already belong to
	 * @returns the suggestions visible to you
	 */
	communitySuggestions: (parent: string, hint: string) => Promise<CommunitySubgroupSuggestion[]>

	/**
	 * Proposes a new subgroup for admin approval.
	 *
	 * @param parent - the community JID
	 * @param proposal - the name and settings to propose
	 * @returns the pending suggestion
	 */
	communitySuggestGroup: (parent: string, proposal: CommunityGroupProposal) => Promise<CommunitySubgroupSuggestion>

	/**
	 * Approves or rejects suggestions as an admin, or cancels your own.
	 *
	 * @param parent - the community JID
	 * @param suggestions - the group and proposer for each suggestion
	 * @param action - what to do with the suggestions
	 * @returns each result, including individual errors
	 */
	communityReviewSuggestions: (
		parent: string,
		suggestions: CommunitySuggestionTarget[],
		action: 'approve' | 'reject' | 'cancel'
	) => Promise<CommunitySuggestionResult[]>

	/**
	 * Gives ownership to another admin. Ask the current owner for confirmation first.
	 *
	 * @param parent - the community JID
	 * @param newOwner - the admin's LID or phone number JID
	 */
	communityTransferOwnership: (parent: string, newOwner: string) => Promise<void>

	/**
	 * Previews a subgroup without joining it.
	 *
	 * @param parent - the community JID
	 * @param child - the subgroup JID
	 * @param hint - a subgroup you already belong to
	 * @returns subgroup details and the state of your request to join
	 */
	communityGroupInfo: (parent: string, child: string, hint?: string) => Promise<CommunityGroupInfo>

	/**
	 * Joins a subgroup or asks its admins for approval.
	 *
	 * @param parent - the community JID
	 * @param child - the subgroup JID
	 * @param kind - use `default_sub_group` for announcements and `sub_group` for other groups
	 * @returns whether you joined or are waiting for approval
	 */
	communityJoinGroup: (
		parent: string,
		child: string,
		kind?: 'sub_group' | 'default_sub_group'
	) => Promise<CommunityJoinResult>

	/**
	 * Lists visible subgroups, starting with the announcements group.
	 *
	 * @param parent - the community JID
	 * @param hint - a subgroup you already belong to
	 * @returns the directory, including groups you can ask to join
	 */
	communitySubgroups: (parent: string, hint?: string) => Promise<CommunitySubgroup[]>

	/**
	 * Counts members without fetching their identities.
	 *
	 * @param parent - the community JID
	 * @param hint - a subgroup you already belong to
	 * @returns the counts supplied by WhatsApp
	 */
	communitySubgroupCounts: (parent: string, hint?: string) => Promise<CommunitySubgroupCount[]>

	/**
	 * Fetches a community's info and members.
	 *
	 * @param jid - the community
	 * @returns the community's name, settings and members
	 */
	communityMetadata: (jid: string) => Promise<GroupMetadata>

	/**
	 * Fetches every community you are in. Also emits them in `groups.update`.
	 *
	 * @returns the communities, by JID
	 */
	communityFetchAllParticipating: () => Promise<{ [jid: string]: GroupMetadata }>

	/**
	 * Creates a community, with its announcements group and a general chat.
	 *
	 * @param subject - the community's name
	 * @param body - its description
	 * @returns the new community, or `null` if it was created but its info couldn't be fetched
	 */
	communityCreate: (subject: string, body: string) => Promise<GroupMetadata | null>

	/**
	 * Creates a group inside a community.
	 *
	 * @param subject - the group's name
	 * @param participants - the people to add
	 * @param parentCommunityJid - the community
	 * @returns the new group, or `null` if it was created but its info couldn't be fetched
	 */
	communityCreateGroup: (
		subject: string,
		participants: string[],
		parentCommunityJid: string
	) => Promise<GroupMetadata | null>

	/**
	 * Leaves a community and its groups.
	 *
	 * @param id - the community
	 */
	communityLeave: (id: string) => Promise<void>

	/**
	 * Renames a community.
	 *
	 * @param jid - the community
	 * @param subject - the new name
	 */
	communityUpdateSubject: (jid: string, subject: string) => Promise<void>

	/**
	 * Changes a community's description.
	 *
	 * @param jid - the community
	 * @param description - the new description; leave it out to remove the current one
	 */
	communityUpdateDescription: (jid: string, description?: string) => Promise<void>

	/**
	 * Adds an existing group to a community.
	 *
	 * @param groupJid - the group
	 * @param parentCommunityJid - the community
	 */
	communityLinkGroup: (groupJid: string, parentCommunityJid: string) => Promise<void>

	/**
	 * Takes a group out of a community. The group itself stays.
	 *
	 * @param groupJid - the group
	 * @param parentCommunityJid - the community
	 */
	communityUnlinkGroup: (groupJid: string, parentCommunityJid: string) => Promise<void>

	/**
	 * Lists the groups in a community.
	 *
	 * @param jid - the community, or any group in it
	 * @returns the community and its groups
	 */
	communityFetchLinkedGroups: (jid: string) => Promise<CommunityLinkedGroups>

	/**
	 * Adds, removes, promotes or demotes members. Removing someone also takes them out of the
	 * community's groups.
	 *
	 * @param jid - the community
	 * @param participants - the people to change
	 * @param action - what to do with them
	 * @returns one result per person; check each `status`
	 */
	communityParticipantsUpdate: (
		jid: string,
		participants: string[],
		action: ParticipantAction
	) => Promise<ParticipantUpdateResult[]>

	/**
	 * Lists the people waiting for an admin to let them in.
	 *
	 * @param jid - the community
	 * @returns the pending requests
	 */
	communityRequestParticipantsList: (jid: string) => Promise<JoinRequest[]>

	/**
	 * Accepts or refuses people waiting to join.
	 *
	 * @param jid - the community
	 * @param participants - the people to answer
	 * @param action - `'approve'` or `'reject'`
	 * @returns one result per person
	 */
	communityRequestParticipantsUpdate: (
		jid: string,
		participants: string[],
		action: 'approve' | 'reject'
	) => Promise<JoinRequestResult[]>

	/**
	 * Gets the code of the community's invite link. The link is `https://chat.whatsapp.com/` plus the code.
	 *
	 * @param jid - the community
	 * @returns the code
	 */
	communityInviteCode: (jid: string) => Promise<string | undefined>

	/**
	 * Replaces the community's invite link. The old link stops working.
	 *
	 * @param jid - the community
	 * @returns the new code
	 */
	communityRevokeInvite: (jid: string) => Promise<string | undefined>

	/**
	 * Joins a community with an invite link.
	 *
	 * @param code - the code at the end of the link, not the whole link
	 * @returns the community's JID. If it approves new members, you aren't in it until an admin accepts
	 */
	communityAcceptInvite: (code: string) => Promise<string | undefined>

	/**
	 * Looks up a community from its invite link, without joining.
	 *
	 * @param code - the code at the end of the link
	 * @returns the community's info
	 */
	communityGetInviteInfo: (code: string) => Promise<GroupMetadata>

	/**
	 * Joins a community with an invite message someone sent you. Updates that message so it shows as used.
	 *
	 * @param key - the key of the invite message, or the JID of the person who sent it
	 * @param inviteMessage - the `groupInviteMessage` in it
	 * @returns the community's JID
	 */
	communityAcceptInviteV4: (
		key: string | WAMessageKey,
		inviteMessage: proto.Message.IGroupInviteMessage
	) => Promise<string | undefined>

	/**
	 * Cancels an invite message you sent to someone.
	 *
	 * @param communityJid - the community
	 * @param invitedJid - the person you invited
	 * @returns whether WhatsApp accepted the request
	 */
	communityRevokeInviteV4: (communityJid: string, invitedJid: string) => Promise<boolean>

	/**
	 * Sets how long messages stay in the community.
	 *
	 * @param jid - the community
	 * @param ephemeralExpiration - in seconds; `0` turns it off
	 */
	communityToggleEphemeral: (jid: string, ephemeralExpiration: number) => Promise<void>

	/**
	 * Sets who can send messages or edit the community info.
	 *
	 * @param jid - the community
	 * @param setting - the setting to turn on; see {@link GroupSetting}
	 */
	communitySettingUpdate: (jid: string, setting: GroupSetting) => Promise<void>

	/**
	 * Sets who can add members.
	 *
	 * @param jid - the community
	 * @param mode - `'admin_add'` for admins only, `'all_member_add'` for everyone
	 */
	communityMemberAddMode: (jid: string, mode: 'admin_add' | 'all_member_add') => Promise<void>

	/**
	 * Sets whether an admin must accept new members.
	 *
	 * @param jid - the community
	 * @param mode - `'on'` to require it
	 */
	communityJoinApprovalMode: (jid: string, mode: 'on' | 'off') => Promise<void>
}
