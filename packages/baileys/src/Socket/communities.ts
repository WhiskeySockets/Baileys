import { Boom } from '@hapi/boom'
import { proto } from 'protococktail'
import {
	type CommunityGroupInfo,
	type CommunityGroupProposal,
	type CommunityJoinResult,
	type CommunitySubgroup,
	type CommunitySubgroupCount,
	type CommunitySubgroupSuggestion,
	type CommunitySuggestionResult,
	type CommunitySuggestionTarget,
	type GroupMetadata,
	type GroupParticipant,
	type ParticipantAction,
	QueryIds,
	type SocketConfig,
	WAMessageAddressingMode,
	type WAMessageKey,
	WAMessageStubType,
	XWAPaths
} from '../Types'
import { generateMessageID, generateMessageIDV2, getGroupMetadataUsernames, unixTimestampSeconds } from '../Utils'
import { isCommunityGroupJid } from '../Utils/community'
import { participantNodesWithTcTokens } from '../Utils/tc-token-utils'
import { normalizeUserJid } from '../Utils/user-jid'
import {
	type BinaryNode,
	getBinaryNodeChild,
	getBinaryNodeChildren,
	getBinaryNodeChildString,
	isLidUser,
	isPnUser,
	jidEncode,
	jidNormalizedUser
} from '../WABinary'
import { makeBusinessSocket } from './business'
import { extractGroupMetadata, getJoinRequestUsernames, getParticipantUsernames } from './groups'
import { executeWMexQuery } from './mex'

type SubgroupNode = {
	id: string
	subject: { value: string; creation_time: string | number }
	properties?: { general_chat?: boolean; hidden_group?: boolean; membership_approval_mode_enabled?: boolean }
	membership_approval_requests?: { total_count?: number }
}

type SuggestionNode = {
	id: string
	subject?: { value?: string }
	description?: { value?: string }
	creator: { id: string }
	creation_time: string | number
	is_existing_group: boolean
	total_participants_count?: number
	hidden_group?: boolean
}

type Edges<T> = { edges: { node: T }[] }

const malformedCommunityReply = () => new Boom('Invalid community response', { statusCode: 502 })

const checkGroups = (...ids: string[]) => {
	if (!ids.every(isCommunityGroupJid)) throw new Boom('Expected a group JID', { statusCode: 400 })
}

const edgeNodes = <T extends { id: string }>(connection?: Edges<T>) => {
	if (!Array.isArray(connection?.edges)) throw malformedCommunityReply()
	return connection.edges.map(edge => {
		if (!isCommunityGroupJid(edge?.node?.id)) throw malformedCommunityReply()
		return edge.node
	})
}

const subgroupInfo = (parentGroupId: string, node: SubgroupNode, defaultSubgroup = false): CommunitySubgroup => {
	if (
		!isCommunityGroupJid(node?.id) ||
		typeof node.subject?.value !== 'string' ||
		node.subject.creation_time === null ||
		!Number.isFinite(Number(node.subject.creation_time))
	)
		throw malformedCommunityReply()
	return {
		id: node.id,
		parentGroupId,
		subject: node.subject.value,
		subjectTime: Number(node.subject.creation_time),
		defaultSubgroup,
		generalSubgroup: node.properties?.general_chat === true,
		hiddenSubgroup: node.properties?.hidden_group === true,
		membershipApprovalMode: node.properties?.membership_approval_mode_enabled === true,
		membershipApprovalRequest: (node.membership_approval_requests?.total_count ?? 0) > 0
	}
}

export const makeCommunitiesSocket = (config: SocketConfig) => {
	const sock = makeBusinessSocket(config)
	const {
		authState,
		serverProps,
		ev,
		ws,
		user,
		query,
		generateMessageTag,
		groupMetadata,
		upsertMessage,
		cleanDirtyBits,
		learnUsernames
	} = sock
	const { logger } = config

	const communityQuery = async (jid: string, type: 'get' | 'set', content: BinaryNode[]) =>
		query({
			tag: 'iq',
			attrs: {
				type,
				xmlns: 'w:g2',
				to: jid
			},
			content
		})

	const communityDirectory = <T>(parent: string, hint: string | undefined, queryId: QueryIds) => {
		checkGroups(parent)
		if (hint !== undefined) checkGroups(hint)
		const variables =
			queryId === QueryIds.COMMUNITY_SUBGROUP_COUNTS
				? { input: { group_jid: parent, query_context: 'INTERACTIVE', sub_group_jid_hint: hint } }
				: { group_id: parent, query_context: 'INTERACTIVE', sub_group_hint_id: hint }
		return executeWMexQuery<T>(variables, queryId, XWAPaths.xwa2_group_query_by_id, query, generateMessageTag)
	}

	const communityMetadata = async (jid: string) => {
		const result = await communityQuery(jid, 'get', [{ tag: 'query', attrs: { request: 'interactive' } }])
		const metadata = extractCommunityMetadata(result)
		learnUsernames(getGroupMetadataUsernames(metadata))
		return metadata
	}

	const communityFetchAllParticipating = async () => {
		const result = await query({
			tag: 'iq',
			attrs: {
				to: '@g.us',
				xmlns: 'w:g2',
				type: 'get'
			},
			content: [
				{
					tag: 'participating',
					attrs: {},
					content: [
						{ tag: 'participants', attrs: {} },
						{ tag: 'description', attrs: {} }
					]
				}
			]
		})
		const data: { [_: string]: GroupMetadata } = {}
		const communitiesChild = getBinaryNodeChild(result, 'communities')
		if (communitiesChild) {
			const communities = getBinaryNodeChildren(communitiesChild, 'community')
			for (const communityNode of communities) {
				const meta = extractCommunityMetadata({
					tag: 'result',
					attrs: {},
					content: [communityNode]
				})
				data[meta.id] = meta
				learnUsernames(getGroupMetadataUsernames(meta))
			}
		} else {
			// the server lists communities as <group> nodes carrying <parent/> inside <groups>
			const groupsChild = getBinaryNodeChild(result, 'groups')
			for (const groupNode of getBinaryNodeChildren(groupsChild, 'group')) {
				if (!getBinaryNodeChild(groupNode, 'parent')) {
					continue
				}

				const meta = extractCommunityMetadata({ tag: 'result', attrs: {}, content: [groupNode] })
				data[meta.id] = meta
				learnUsernames(getGroupMetadataUsernames(meta))
			}
		}

		ev.emit('groups.update', Object.values(data))

		return data
	}

	async function parseGroupResult(node: BinaryNode) {
		logger.debug({ node }, 'parseGroupResult')
		const groupNode = getBinaryNodeChild(node, 'group')
		if (groupNode?.attrs.id) {
			try {
				const groupJid = groupNode.attrs.id.includes('@') ? groupNode.attrs.id : jidEncode(groupNode.attrs.id, 'g.us')
				const metadata = await groupMetadata(groupJid)
				return metadata ? metadata : Optional.empty()
			} catch (err) {
				logger.error({ err }, 'Error parsing group metadata')
				return Optional.empty()
			}
		}

		return Optional.empty()
	}

	const Optional = {
		empty: () => null,
		of: (value: null) => (value !== null ? { value } : null)
	}

	ws.on('CB:ib,,dirty', async (node: BinaryNode) => {
		const { attrs } = getBinaryNodeChild(node, 'dirty')!
		if (attrs.type !== 'communities') {
			return
		}

		await communityFetchAllParticipating()
		await cleanDirtyBits('groups')
	})

	return Object.assign(sock, {
		communityMetadata,
		communityCreate: async (subject: string, body: string) => {
			const descriptionId = generateMessageID().substring(0, 12)

			const result = await communityQuery('@g.us', 'set', [
				{
					tag: 'create',
					attrs: { subject },
					content: [
						{
							tag: 'description',
							attrs: { id: descriptionId },
							content: [
								{
									tag: 'body',
									attrs: {},
									content: Buffer.from(body || '', 'utf-8')
								}
							]
						},
						{
							tag: 'parent',
							attrs: { default_membership_approval_mode: 'request_required' }
						},
						{
							tag: 'allow_non_admin_sub_group_creation',
							attrs: {}
						},
						{
							tag: 'create_general_chat',
							attrs: {}
						}
					]
				}
			])

			return await parseGroupResult(result)
		},
		communityCreateGroup: async (subject: string, participants: string[], parentCommunityJid: string) => {
			const key = generateMessageIDV2()
			const result = await communityQuery('@g.us', 'set', [
				{
					tag: 'create',
					attrs: {
						subject,
						key
					},
					content: [
						...(await participantNodesWithTcTokens(sock, participants, serverProps.privacyTokenOnGroupCreate, logger)),
						{ tag: 'linked_parent', attrs: { jid: parentCommunityJid } }
					]
				}
			])
			return await parseGroupResult(result)
		},
		communityLeave: async (id: string) => {
			// WAWebGroupExitJob.leaveCommunities: communities leave via <linked_groups parent_group_jid="..."/>
			await communityQuery('@g.us', 'set', [
				{
					tag: 'leave',
					attrs: {},
					content: [{ tag: 'linked_groups', attrs: { parent_group_jid: id } }]
				}
			])
		},
		communityUpdateSubject: async (jid: string, subject: string) => {
			await communityQuery(jid, 'set', [
				{
					tag: 'subject',
					attrs: {},
					content: Buffer.from(subject, 'utf-8')
				}
			])
		},
		communityLinkGroup: async (groupJid: string, parentCommunityJid: string) => {
			await communityQuery(parentCommunityJid, 'set', [
				{
					tag: 'links',
					attrs: {},
					content: [
						{
							tag: 'link',
							attrs: { link_type: 'sub_group' },
							content: [{ tag: 'group', attrs: { jid: groupJid } }]
						}
					]
				}
			])
		},
		communityUnlinkGroup: async (groupJid: string, parentCommunityJid: string) => {
			await communityQuery(parentCommunityJid, 'set', [
				{
					tag: 'unlink',
					attrs: { unlink_type: 'sub_group' },
					content: [{ tag: 'group', attrs: { jid: groupJid } }]
				}
			])
		},
		communitySubgroups: async (parent: string, hint?: string): Promise<CommunitySubgroup[]> => {
			const data = await communityDirectory<{ default_sub_group: SubgroupNode; sub_groups: Edges<SubgroupNode> }>(
				parent,
				hint,
				QueryIds.COMMUNITY_SUBGROUPS
			)
			if (!data?.default_sub_group) throw malformedCommunityReply()
			return [
				subgroupInfo(parent, data.default_sub_group, true),
				...edgeNodes(data.sub_groups).map(node => subgroupInfo(parent, node))
			]
		},
		communitySubgroupCounts: async (parent: string, hint?: string): Promise<CommunitySubgroupCount[]> => {
			const data = await communityDirectory<{ sub_groups: Edges<{ id: string; total_participants_count: number }> }>(
				parent,
				hint,
				QueryIds.COMMUNITY_SUBGROUP_COUNTS
			)
			return edgeNodes(data?.sub_groups).map(({ id, total_participants_count: participantCount }) => {
				if (!Number.isSafeInteger(participantCount) || participantCount < 0) throw malformedCommunityReply()
				return { id, participantCount }
			})
		},
		communityGroupInfo: async (parent: string, child: string, hint?: string): Promise<CommunityGroupInfo> => {
			checkGroups(parent, child)
			if (hint !== undefined) checkGroups(hint)
			const result = await communityQuery(parent, 'get', [
				{ tag: 'query_linked', attrs: { type: 'sub_group', jid: child, ...(hint ? { sub_group_jid: hint } : {}) } }
			])
			const linked = getBinaryNodeChild(result, 'linked_group')
			const group = getBinaryNodeChild(linked, 'group')
			if (linked?.attrs.jid !== child || !group?.attrs.id) throw malformedCommunityReply()
			const metadata = extractGroupMetadata(linked)
			if (metadata.id !== child) throw malformedCommunityReply()
			learnUsernames(getGroupMetadataUsernames(metadata))
			const request = getBinaryNodeChild(group, 'membership_approval_request')
			const mode = getBinaryNodeChild(group, 'membership_approval_mode')
			return {
				...metadata,
				linkedParent: parent,
				joinApprovalMode: getBinaryNodeChild(mode, 'group_join')?.attrs.state === 'on',
				membershipApprovalRequest: !!request && request.attrs.error !== '304',
				adminRequestRequired: !!getBinaryNodeChild(group, 'admin_request_required'),
				hiddenSubgroup: !!getBinaryNodeChild(group, 'hidden_group')
			}
		},
		communityJoinGroup: async (
			parent: string,
			child: string,
			kind: 'sub_group' | 'default_sub_group' = 'sub_group'
		): Promise<CommunityJoinResult> => {
			checkGroups(parent, child)
			if (kind !== 'sub_group' && kind !== 'default_sub_group')
				throw new Boom('Invalid subgroup type', { statusCode: 400 })
			const result = await communityQuery(parent, 'set', [
				{ tag: 'join_linked_group', attrs: { type: kind, jid: child } }
			])
			if (result?.tag !== 'iq' || result.attrs.type !== 'result') throw malformedCommunityReply()
			return { jid: child, outcome: getBinaryNodeChild(result, 'membership_approval_request') ? 'pending' : 'joined' }
		},
		communityFetchLinkedGroups: async (jid: string) => {
			let communityJid = jid
			let isCommunity = false

			// Try to determine if it is a subgroup or a community
			const metadata = await groupMetadata(jid)
			if (metadata.linkedParent) {
				// It is a subgroup, get the community jid
				communityJid = metadata.linkedParent
			} else {
				// It is a community
				isCommunity = true
			}

			// Fetch all subgroups of the community
			const result = await communityQuery(communityJid, 'get', [{ tag: 'sub_groups', attrs: {} }])

			const linkedGroupsData = []
			const subGroupsNode = getBinaryNodeChild(result, 'sub_groups')
			if (subGroupsNode) {
				const groupNodes = getBinaryNodeChildren(subGroupsNode, 'group')
				for (const groupNode of groupNodes) {
					linkedGroupsData.push({
						id: groupNode.attrs.id ? jidEncode(groupNode.attrs.id, 'g.us') : undefined,
						subject: groupNode.attrs.subject || '',
						creation: groupNode.attrs.creation ? Number(groupNode.attrs.creation) : undefined,
						owner: groupNode.attrs.creator ? jidNormalizedUser(groupNode.attrs.creator) : undefined,
						size: groupNode.attrs.size ? Number(groupNode.attrs.size) : undefined
					})
				}
			}

			return {
				communityJid,
				isCommunity,
				linkedGroups: linkedGroupsData
			}
		},
		communityRequestParticipantsList: async (jid: string) => {
			const result = await communityQuery(jid, 'get', [
				{
					tag: 'membership_approval_requests',
					attrs: {}
				}
			])
			const node = getBinaryNodeChild(result, 'membership_approval_requests')
			const participants = getBinaryNodeChildren(node, 'membership_approval_request')
			learnUsernames(getJoinRequestUsernames(participants))
			return participants.map(v => v.attrs)
		},
		communityRequestParticipantsUpdate: async (jid: string, participants: string[], action: 'approve' | 'reject') => {
			const result = await communityQuery(jid, 'set', [
				{
					tag: 'membership_requests_action',
					attrs: {},
					content: [
						{
							tag: action,
							attrs: {},
							content: participants.map(jid => ({
								tag: 'participant',
								attrs: { jid }
							}))
						}
					]
				}
			])
			const node = getBinaryNodeChild(result, 'membership_requests_action')
			const nodeAction = getBinaryNodeChild(node, action)
			const participantsAffected = getBinaryNodeChildren(nodeAction, 'participant')
			learnUsernames(getParticipantUsernames(participantsAffected))
			return participantsAffected.map(p => {
				return { status: p.attrs.error || '200', jid: p.attrs.jid }
			})
		},
		communityParticipantsUpdate: async (jid: string, participants: string[], action: ParticipantAction) => {
			const participantNodes = await participantNodesWithTcTokens(
				sock,
				participants,
				action === 'add' && serverProps.privacyTokenOnGroupAdd,
				logger
			)
			const isAdminAction = action === 'promote' || action === 'demote'
			// WASmaxGroupsPromoteDemoteAdminRPC wraps community admin promote/demote inside <admin>
			const actionNode: BinaryNode = isAdminAction
				? {
						tag: 'admin',
						attrs: {},
						content: [{ tag: action, attrs: {}, content: participantNodes }]
					}
				: {
						tag: action,
						attrs: action === 'remove' ? { linked_groups: 'true' } : {},
						content: participantNodes
					}

			const result = await communityQuery(jid, 'set', [actionNode])
			const node = isAdminAction
				? getBinaryNodeChild(result, 'admin') || getBinaryNodeChild(result, action)
				: getBinaryNodeChild(result, action)
			const participantsAffected = getBinaryNodeChildren(node, 'participant')
			learnUsernames(getParticipantUsernames(participantsAffected))
			return participantsAffected.map(p => {
				return {
					status: p.attrs.error || '200',
					jid: p.attrs.jid,
					...(p.attrs.phone_number ? { phoneNumber: p.attrs.phone_number } : {}),
					content: p
				}
			})
		},
		communityUpdateDescription: async (jid: string, description?: string) => {
			const metadata = await communityMetadata(jid)
			const prev = metadata.descId ?? null

			await communityQuery(jid, 'set', [
				{
					tag: 'description',
					attrs: {
						...(description ? { id: generateMessageID() } : { delete: 'true' }),
						...(prev ? { prev } : {})
					},
					content: description ? [{ tag: 'body', attrs: {}, content: Buffer.from(description, 'utf-8') }] : undefined
				}
			])
		},
		communityInviteCode: async (jid: string) => {
			const result = await communityQuery(jid, 'get', [{ tag: 'invite', attrs: {} }])
			const inviteNode = getBinaryNodeChild(result, 'invite')
			return inviteNode?.attrs.code
		},
		communityRevokeInvite: async (jid: string) => {
			const result = await communityQuery(jid, 'set', [{ tag: 'invite', attrs: {} }])
			const inviteNode = getBinaryNodeChild(result, 'invite')
			return inviteNode?.attrs.code
		},
		communityAcceptInvite: async (code: string) => {
			const results = await communityQuery('@g.us', 'set', [{ tag: 'invite', attrs: { code } }])
			// WAWebGroupInviteJob: w:g2 answers with <group jid/> or <membership_approval_request jid/>
			const result =
				getBinaryNodeChild(results, 'group') ||
				getBinaryNodeChild(results, 'membership_approval_request') ||
				getBinaryNodeChild(results, 'community')
			return result?.attrs.jid
		},

		/**
		 * revoke a v4 invite for someone
		 * @param communityJid community jid
		 * @param invitedJid jid of person you invited
		 * @returns true if successful
		 */
		communityRevokeInviteV4: async (communityJid: string, invitedJid: string) => {
			const result = await communityQuery(communityJid, 'set', [
				{ tag: 'revoke', attrs: {}, content: [{ tag: 'participant', attrs: { jid: invitedJid } }] }
			])
			return !!result
		},

		/**
		 * accept a CommunityInviteMessage
		 * @param key the key of the invite message, or optionally only provide the jid of the person who sent the invite
		 * @param inviteMessage the message to accept
		 */
		communityAcceptInviteV4: ev.createBufferedFunction(
			async (key: string | WAMessageKey, inviteMessage: proto.Message.IGroupInviteMessage) => {
				key = typeof key === 'string' ? { remoteJid: key } : key
				const results = await communityQuery(inviteMessage.groupJid!, 'set', [
					{
						tag: 'accept',
						attrs: {
							code: inviteMessage.inviteCode!,
							expiration: inviteMessage.inviteExpiration!.toString(),
							admin: key.remoteJid!
						}
					}
				])

				// if we have the full message key
				// update the invite message to be expired
				if (key.id) {
					// create new invite message that is expired
					inviteMessage = proto.Message.GroupInviteMessage.fromObject(inviteMessage)
					inviteMessage.inviteExpiration = 0
					inviteMessage.inviteCode = ''
					ev.emit('messages.update', [
						{
							key,
							update: {
								message: {
									groupInviteMessage: inviteMessage
								}
							}
						}
					])
				}

				// generate the community add message
				await upsertMessage(
					{
						key: {
							remoteJid: inviteMessage.groupJid,
							id: generateMessageIDV2(user?.id),
							fromMe: false,
							participant: key.remoteJid // TODO: investigate if this makes any sense at all
						},
						messageStubType: WAMessageStubType.GROUP_PARTICIPANT_ADD,
						messageStubParameters: [
							JSON.stringify(
								getBinaryNodeChild(results, 'membership_approval_request')
									? { ...authState.creds.me, joinRequestPending: true }
									: authState.creds.me
							)
						],
						participant: key.remoteJid,
						messageTimestamp: unixTimestampSeconds()
					},
					'notify'
				)

				return results.attrs.from
			}
		),
		communityGetInviteInfo: async (code: string) => {
			const results = await communityQuery('@g.us', 'get', [{ tag: 'invite', attrs: { code } }])
			const metadata = extractCommunityMetadata(results)
			learnUsernames(getGroupMetadataUsernames(metadata))
			return metadata
		},
		communityToggleEphemeral: async (jid: string, ephemeralExpiration: number) => {
			const content: BinaryNode = ephemeralExpiration
				? { tag: 'ephemeral', attrs: { expiration: ephemeralExpiration.toString() } }
				: { tag: 'not_ephemeral', attrs: {} }
			await communityQuery(jid, 'set', [content])
		},
		communitySettingUpdate: async (
			jid: string,
			setting: 'announcement' | 'not_announcement' | 'locked' | 'unlocked'
		) => {
			await communityQuery(jid, 'set', [{ tag: setting, attrs: {} }])
		},
		communityMemberAddMode: async (jid: string, mode: 'admin_add' | 'all_member_add') => {
			await communityQuery(jid, 'set', [{ tag: 'member_add_mode', attrs: {}, content: mode }])
		},
		communityJoinApprovalMode: async (jid: string, mode: 'on' | 'off') => {
			// WASmaxGroupsSetPropertyRPC uses <group_join> for both groups and communities
			await communityQuery(jid, 'set', [
				{ tag: 'membership_approval_mode', attrs: {}, content: [{ tag: 'group_join', attrs: { state: mode } }] }
			])
		},
		communityAllowMemberGroupCreation: async (parent: string, allowed: boolean) => {
			checkGroups(parent)
			if (typeof allowed !== 'boolean') throw new Boom('Expected a group creation permission', { statusCode: 400 })
			const result = await executeWMexQuery<{ id?: string; state?: string } | null>(
				{ group_id: parent, update: { allow_non_admin_sub_group_creation: allowed } },
				QueryIds.GROUP_UPDATE_PROPERTY,
				XWAPaths.xwa2_group_update_property,
				query,
				generateMessageTag
			)
			if (result?.id !== parent || !result.state) throw malformedCommunityReply()
			if (result.state !== 'ACTIVE') throw new Boom('Community is not active', { statusCode: 405 })
		},
		communitySuggestions: async (parent: string, hint: string): Promise<CommunitySubgroupSuggestion[]> => {
			checkGroups(hint)
			const result = await communityDirectory<{ sub_group_suggestions: Edges<SuggestionNode> }>(
				parent,
				hint,
				QueryIds.COMMUNITY_SUBGROUP_SUGGESTIONS
			)
			return edgeNodes(result?.sub_group_suggestions).map(node => {
				const owner = normalizeUserJid(node.creator?.id)
				if (
					!owner ||
					typeof node.is_existing_group !== 'boolean' ||
					node.creation_time === null ||
					!Number.isFinite(Number(node.creation_time))
				)
					throw malformedCommunityReply()
				return {
					id: node.id,
					parentGroupId: parent,
					subject: node.subject?.value ?? '',
					owner,
					creation: Number(node.creation_time),
					isExistingGroup: node.is_existing_group,
					...(typeof node.description?.value === 'string' ? { desc: node.description.value } : {}),
					...(typeof node.total_participants_count === 'number'
						? { participantCount: node.total_participants_count }
						: {}),
					...(typeof node.hidden_group === 'boolean' ? { hiddenSubgroup: node.hidden_group } : {})
				}
			})
		},
		communitySuggestGroup: async (
			parent: string,
			proposal: CommunityGroupProposal
		): Promise<CommunitySubgroupSuggestion> => {
			checkGroups(parent)
			if (!proposal?.subject?.trim()) throw new Boom('A subgroup name is required', { statusCode: 400 })
			const {
				subject,
				description,
				restrict,
				announce,
				joinApprovalMode = true,
				memberAddMode = 'all_member_add',
				memberShareGroupHistoryMode = 'admin_share'
			} = proposal
			const content: BinaryNode[] = [{ tag: 'subject', attrs: {}, content: Buffer.from(subject) }]
			if (description !== undefined)
				content.push({
					tag: 'description',
					attrs: {},
					content: [{ tag: 'body', attrs: {}, content: Buffer.from(description) }]
				})
			if (restrict) content.push({ tag: 'locked', attrs: {} })
			if (announce) content.push({ tag: 'announcement', attrs: {} })
			content.push(
				{
					tag: 'membership_approval_mode',
					attrs: {},
					content: [{ tag: 'group_join', attrs: { state: joinApprovalMode ? 'on' : 'off' } }]
				},
				{ tag: 'member_add_mode', attrs: {}, content: memberAddMode },
				{ tag: 'member_share_group_history_mode', attrs: {}, content: memberShareGroupHistoryMode }
			)
			const result = await communityQuery(parent, 'set', [{ tag: 'sub_group_suggestion', attrs: {}, content }])
			const suggestion = getBinaryNodeChild(result, 'sub_group_suggestion')
			const owner = normalizeUserJid(suggestion?.attrs.creator)
			const creation = Number(suggestion?.attrs.creation)
			if (!isCommunityGroupJid(suggestion?.attrs.jid) || !owner || !Number.isSafeInteger(creation) || creation < 0)
				throw malformedCommunityReply()
			const descError = getBinaryNodeChild(suggestion, 'description')?.attrs.error
			return {
				id: suggestion.attrs.jid,
				parentGroupId: parent,
				subject,
				owner,
				creation,
				isExistingGroup: false,
				...(!descError && description !== undefined ? { desc: description } : {})
			}
		},
		communityReviewSuggestions: async (
			parent: string,
			suggestions: CommunitySuggestionTarget[],
			action: 'approve' | 'reject' | 'cancel'
		): Promise<CommunitySuggestionResult[]> => {
			checkGroups(parent)
			if (!['approve', 'reject', 'cancel'].includes(action) || !suggestions.length || suggestions.length > 1000)
				throw new Boom('Invalid suggestion action or count', { statusCode: 400 })
			const requested = new Set<string>()
			const content = suggestions.map(({ id, owner }): BinaryNode => {
				checkGroups(id)
				const creator = normalizeUserJid(owner)
				if (action !== 'cancel' && !creator) throw new Boom('A suggestion owner is required', { statusCode: 400 })
				const attrs: Record<string, string> = { jid: id }
				if (action !== 'cancel' && creator) attrs.creator = creator
				const key = JSON.stringify([id, attrs.creator])
				if (requested.has(key)) throw new Boom('Duplicate suggestion', { statusCode: 400 })
				requested.add(key)
				return { tag: 'sub_group_suggestion', attrs }
			})
			const result = await communityQuery(parent, 'set', [
				{ tag: 'sub_group_suggestions_action', attrs: {}, content: [{ tag: action, attrs: {}, content }] }
			])
			const wrapper = getBinaryNodeChild(result, 'sub_group_suggestions_action')
			const nodes = getBinaryNodeChildren(getBinaryNodeChild(wrapper, action), 'sub_group_suggestion')
			if (!nodes.length) throw malformedCommunityReply()
			// WhatsApp has already applied the action, and may name the owner by phone number instead of LID
			const results = nodes.flatMap(({ attrs }): CommunitySuggestionResult[] => {
				if (!attrs.jid) return []
				const owner = action === 'cancel' ? undefined : normalizeUserJid(attrs.creator)
				return [{ id: attrs.jid, ...(owner ? { owner } : {}), status: attrs.error || '200' }]
			})
			const answered = new Set(results.map(({ id, owner }) => JSON.stringify([id, owner])))
			const unanswered = content.flatMap(({ attrs }): CommunitySuggestionResult[] => {
				const { jid: id, creator: owner } = attrs as { jid: string; creator?: string }
				if (answered.has(JSON.stringify([id, owner]))) return []
				// the reply may name this owner in the other address form, so go by how many rows the group got
				const sameGroup = (item: { id: string }) => item.id === id
				if (results.filter(sameGroup).length >= suggestions.filter(sameGroup).length) return []
				return [{ id, ...(owner ? { owner } : {}), status: 'unknown' }]
			})
			return [...results, ...unanswered]
		},
		communityTransferOwnership: async (parent: string, newOwner: string) => {
			checkGroups(parent)
			const user = normalizeUserJid(newOwner)
			if (!user) throw new Boom('Expected a new owner JID', { statusCode: 400 })
			const result = await executeWMexQuery<{ group_id?: string } | null>(
				{ input: { group_id: parent, role_updates: [{ new_role: 'SUPERADMIN_MEMBER', user_jid: user }] } },
				QueryIds.COMMUNITY_TRANSFER_OWNERSHIP,
				XWAPaths.xwa2_group_update_users_role,
				query,
				generateMessageTag
			)
			if (result?.group_id !== parent) throw malformedCommunityReply()
		},
		communityFetchAllParticipating
	})
}

export const extractCommunityMetadata = (result: BinaryNode) => {
	const community = getBinaryNodeChild(result, 'community')
	if (!community) {
		// w:g2 answers community queries with a <group> node (with <parent/> for the community itself),
		// the same shape as group metadata; that parser also surfaces <error> responses
		return extractGroupMetadata(result)
	}

	const descChild = getBinaryNodeChild(community, 'description')
	let desc: string | undefined
	let descId: string | undefined
	if (descChild) {
		desc = getBinaryNodeChildString(descChild, 'body')
		descId = descChild.attrs.id
	}

	const communityId = community.attrs.id?.includes('@')
		? community.attrs.id
		: jidEncode(community.attrs.id || '', 'g.us')
	const eph = getBinaryNodeChild(community, 'ephemeral')?.attrs.expiration
	const memberAddMode = getBinaryNodeChildString(community, 'member_add_mode') === 'all_member_add'
	const metadata: GroupMetadata = {
		id: communityId,
		subject: community.attrs.subject || '',
		subjectOwner: community.attrs.s_o,
		subjectOwnerUsername: community.attrs.s_o_username,
		subjectTime: Number(community.attrs.s_t || 0),
		size: getBinaryNodeChildren(community, 'participant').length,
		creation: Number(community.attrs.creation || 0),
		owner: community.attrs.creator ? jidNormalizedUser(community.attrs.creator) : undefined,
		ownerUsername: community.attrs.creator_username,
		desc,
		descId,
		descOwner: descChild?.attrs.participant,
		descOwnerUsername: descChild?.attrs.participant_username,
		linkedParent: getBinaryNodeChild(community, 'linked_parent')?.attrs.jid || undefined,
		restrict: !!getBinaryNodeChild(community, 'locked'),
		announce: !!getBinaryNodeChild(community, 'announcement'),
		isCommunity: !!getBinaryNodeChild(community, 'parent'),
		isCommunityAnnounce: !!(
			getBinaryNodeChild(community, 'default_sub_group') || getBinaryNodeChild(community, 'default_sub_community')
		),
		joinApprovalMode: !!getBinaryNodeChild(community, 'membership_approval_mode'),
		memberAddMode,
		participants: getBinaryNodeChildren(community, 'participant').map(({ attrs }) => {
			return {
				id: attrs.jid!,
				phoneNumber: isLidUser(attrs.jid) && isPnUser(attrs.phone_number) ? attrs.phone_number : undefined,
				lid: isPnUser(attrs.jid) && isLidUser(attrs.lid) ? attrs.lid : undefined,
				username: attrs.participant_username || attrs.username || undefined,
				admin: (attrs.type || null) as GroupParticipant['admin']
			}
		}),
		ephemeralDuration: eph ? +eph : undefined,
		addressingMode: community.attrs.addressing_mode === 'lid' ? WAMessageAddressingMode.LID : WAMessageAddressingMode.PN
	}
	return metadata
}
