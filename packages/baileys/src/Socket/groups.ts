import { Boom } from '@hapi/boom'
import { proto } from 'protococktail'
import type {
	GroupAdminReport,
	GroupBatchMetadataResult,
	GroupCreateOptions,
	GroupInvitePictureSource,
	GroupJoinResult,
	GroupMemberLinkMode,
	GroupMemberShareHistoryMode,
	GroupMembershipRequest,
	GroupMetadata,
	GroupParticipant,
	LIDMapping,
	ParticipantAction,
	ParticipantUpdateResult,
	SocketConfig,
	UsernameUpdate,
	WAMessageKey
} from '../Types'
import { QueryIds, WAMessageAddressingMode, WAMessageStubType, XWAPaths } from '../Types'
import { generateMessageIDV2, getGroupMetadataUsernames, unixTimestampSeconds } from '../Utils'
import { describeError } from '../Utils/describe-error'
import { participantNodesWithTcTokens } from '../Utils/tc-token-utils'
import {
	areJidsSameUser,
	type BinaryNode,
	getBinaryNodeChild,
	getBinaryNodeChildren,
	getBinaryNodeChildString,
	isHostedLidUser,
	isHostedPnUser,
	isJidGroup,
	isLidUser,
	isPnUser,
	jidEncode,
	jidNormalizedUser,
	S_WHATSAPP_NET
} from '../WABinary'
import { makeChatsSocket } from './chats'
import { executeWMexQuery } from './mex'

export const isLidJid = (jid: string | undefined) => Boolean(isLidUser(jid) || isHostedLidUser(jid))
export const isPnJid = (jid: string | undefined) => Boolean(isPnUser(jid) || isHostedPnUser(jid))

/** adds the pair when one of the two is a LID and the other a phone number */
export const addLIDMapping = (pairs: LIDMapping[], a?: string, b?: string) => {
	if (!a || !b) return
	if (isLidJid(a) && isPnJid(b)) {
		pairs.push({ lid: a, pn: b })
	} else if (isPnJid(a) && isLidJid(b)) {
		pairs.push({ lid: b, pn: a })
	}
}

const NO_USERNAMES: UsernameUpdate[] = []

/** usernames on `<participant>` and `<requested_user>` nodes, keyed by the LID when the node gives one, like message keys */
export const getParticipantUsernames = (nodes: BinaryNode[], includeRequestor = false): UsernameUpdate[] => {
	let updates: UsernameUpdate[] | undefined
	for (const { attrs } of nodes) {
		const username = attrs.participant_username || attrs.username
		if (username) (updates ??= []).push({ id: isLidJid(attrs.lid) ? attrs.lid : attrs.jid, username })
		if (includeRequestor && attrs.requestor_username) {
			;(updates ??= []).push({ id: attrs.requestor || attrs.jid, username: attrs.requestor_username })
		}
	}

	return updates ?? NO_USERNAMES
}

/** usernames of the people asking to join a group and of whoever asked for them (WAWebGroupMembershipApprovalRequestWrites) */
export const getJoinRequestUsernames = (nodes: BinaryNode[]): UsernameUpdate[] => getParticipantUsernames(nodes, true)

/** Extract LID-PN mappings carried on group metadata (mirrors WAWebLidMappingUsernameLearnUtils). */
export const collectGroupMetadataLidMappings = (metadata: GroupMetadata): LIDMapping[] => {
	const pairs: LIDMapping[] = []
	addLIDMapping(pairs, metadata.owner, metadata.ownerPn)
	addLIDMapping(pairs, metadata.subjectOwner, metadata.subjectOwnerPn)
	addLIDMapping(pairs, metadata.descOwner, metadata.descOwnerPn)
	for (const p of metadata.participants) {
		addLIDMapping(pairs, p.id, p.phoneNumber)
		addLIDMapping(pairs, p.id, p.lid)
	}

	return pairs
}

const MAX_BATCH_PARTICIPANTS = 50_000

/** splits groups so each batch stays under `max` participants; a larger group gets its own batch */
const batchBySize = (groups: { jid: string; size: number }[], max: number) => {
	const batches: string[][] = []
	let total = Infinity
	for (const { jid, size } of groups) {
		if (total + size > max) {
			batches.push([])
			total = 0
		}

		batches.at(-1)!.push(jid)
		total += size
	}

	return batches
}

export const makeGroupsSocket = (config: SocketConfig) => {
	const { logger } = config
	const sock = makeChatsSocket(config)
	const {
		authState,
		serverProps,
		ev,
		ws,
		user,
		query,
		generateMessageTag,
		upsertMessage,
		learnUsernames,
		learnLIDMappings,
		cleanDirtyBits
	} = sock

	const storeLidMappings = async (pairs: LIDMapping[]) => {
		await learnLIDMappings(pairs).catch(err =>
			config.logger.warn({ err: describeError(err) }, 'failed to store LID-PN mappings from group metadata')
		)
	}

	const groupQuery = async (jid: string, type: 'get' | 'set', content: BinaryNode[]) =>
		query({
			tag: 'iq',
			attrs: {
				type,
				xmlns: 'w:g2',
				to: jid
			},
			content
		})

	const groupMetadata = async (jid: string) => {
		const result = await groupQuery(jid, 'get', [{ tag: 'query', attrs: { request: 'interactive' } }])
		const metadata = extractGroupMetadata(result)
		learnUsernames(getGroupMetadataUsernames(metadata))
		await storeLidMappings(collectGroupMetadataLidMappings(metadata))
		return metadata
	}

	const readGroups = (
		node: BinaryNode,
		data: Record<string, GroupMetadata>,
		lidMappings: LIDMapping[],
		truncatedGroups: GroupBatchMetadataResult['truncated'],
		errors?: GroupBatchMetadataResult['errors'],
		missing?: Set<string>
	) => {
		for (const groupNode of getBinaryNodeChildren(getBinaryNodeChild(node, 'groups'), 'group')) {
			const { id, truncated, size, error } = groupNode.attrs
			if (!id) continue
			const jid = id.includes('@') ? id : jidEncode(id, 'g.us')
			if (missing && !missing.delete(jid)) continue
			if (error) {
				if (errors) errors.push({ jid, status: error })
				else config.logger.warn({ error }, 'could not read a participating group')
				continue
			}

			if (truncated === 'true') {
				truncatedGroups.push({ jid, size: Number(size) || 0 })
				continue
			}

			const meta = extractGroupMetadata({ tag: 'result', attrs: {}, content: [groupNode] })
			data[meta.id] = meta
			learnUsernames(getGroupMetadataUsernames(meta))
			lidMappings.push(...collectGroupMetadataLidMappings(meta))
		}
	}

	const queryGroups = (jids: string[], context?: string) =>
		groupQuery('@g.us', 'get', [
			{
				tag: 'query',
				attrs: context ? { context } : {},
				content: jids.map(jid => ({ tag: 'group', attrs: { jid } }))
			}
		])

	/** Fetch metadata for specific groups without listing all participating groups. */
	const groupMetadataBatch = async (jids: string[]): Promise<GroupBatchMetadataResult> => {
		const missing = new Set(jids)
		const groups: Record<string, GroupMetadata> = {}
		const errors: GroupBatchMetadataResult['errors'] = []
		const truncated: GroupBatchMetadataResult['truncated'] = []
		if (missing.size > 10_000) throw new Boom('Too many groups in a batch', { statusCode: 400 })
		if (missing.size) {
			const pairs: LIDMapping[] = []
			readGroups(await queryGroups([...missing]), groups, pairs, truncated, errors, missing)
			if (pairs.length) await storeLidMappings(pairs)
		}

		return { groups, errors, truncated, missing: [...missing] }
	}

	const groupFetchAllParticipating = async () => {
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
		const lidMappings: LIDMapping[] = []
		const truncatedGroups: { jid: string; size: number }[] = []

		readGroups(result, data, lidMappings, truncatedGroups)

		// Large groups come back without their participants, and are asked for again in batches
		// of 50k participants (WAWebQueryAndUpdateGroupMetadataJob)
		for (const jids of batchBySize(truncatedGroups.splice(0), MAX_BATCH_PARTICIPANTS)) {
			try {
				readGroups(await queryGroups(jids, 'get_participating_groups_paginated'), data, lidMappings, truncatedGroups)
			} catch (err) {
				config.logger.warn(
					{ err: describeError(err), count: jids.length },
					'failed to fetch large participating groups'
				)
			}
		}

		if (truncatedGroups.length) {
			config.logger.warn(
				{ count: truncatedGroups.length, sizes: truncatedGroups.map(g => g.size) },
				'large participating groups came back truncated again'
			)
		}

		await storeLidMappings(lidMappings)
		ev.emit('groups.update', Object.values(data))

		return data
	}

	ws.on('CB:ib,,dirty', async (node: BinaryNode) => {
		const { attrs } = getBinaryNodeChild(node, 'dirty')!
		if (attrs.type !== 'groups') {
			return
		}

		await groupFetchAllParticipating()
		await cleanDirtyBits('groups')
	})

	// The socket stores IQ errors in Boom.data. Preview callers need to distinguish unavailable and expired links.
	const inviteError = (err: unknown): never => {
		if (err instanceof Boom && typeof err.data === 'number' && err.data >= 400 && err.data <= 599) {
			const unavailable = new Boom('Group invitation unavailable', { statusCode: err.data, data: err.data })
			// how long WhatsApp asks to wait
			const { rateLimit } = err.output.payload
			if (rateLimit) unavailable.output.payload.rateLimit = rateLimit
			throw unavailable
		}

		throw err
	}

	const privateInvite = (invite: proto.Message.IGroupInviteMessage, admin?: string | null) => {
		const { groupJid: jid, inviteCode: code, inviteExpiration } = invite
		if (!jid || !code || !admin || !Number.isSafeInteger(Number(inviteExpiration)) || !inviteExpiration) {
			throw new Boom('Incomplete group invitation', { statusCode: 400 })
		}

		return { jid, attrs: { code, expiration: inviteExpiration.toString(), admin } }
	}

	const acceptPrivateInvite = async (
		inviteMessage: proto.Message.IGroupInviteMessage,
		key: string | WAMessageKey,
		legacy: boolean
	) => {
		key = typeof key === 'string' ? { remoteJid: key } : key
		const { jid, attrs } = privateInvite(inviteMessage, key.remoteJid)
		const results = await groupQuery(jid, 'set', [{ tag: 'accept', attrs }])
		if (
			!legacy &&
			(results.attrs.type !== 'result' || !isJidGroup(results.attrs.from) || !areJidsSameUser(results.attrs.from, jid))
		) {
			throw new Boom('Unexpected private invitation response', { statusCode: 502 })
		}

		const pending = !!getBinaryNodeChild(results, 'membership_approval_request')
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

		// Older callers receive the local add even when the server only recorded a request.
		if (!pending || legacy) {
			await upsertMessage(
				{
					key: {
						remoteJid: inviteMessage.groupJid,
						id: generateMessageIDV2(user?.id),
						fromMe: false,
						participant: key.remoteJid
					},
					messageStubType: WAMessageStubType.GROUP_PARTICIPANT_ADD,
					messageStubParameters: [
						JSON.stringify(pending ? { ...authState.creds.me, joinRequestPending: true } : authState.creds.me)
					],
					participant: key.remoteJid,
					messageTimestamp: unixTimestampSeconds()
				},
				'notify'
			)
		}

		return { jid, pending, from: results.attrs.from }
	}

	/** Return the raw attributes of each pending membership request. */
	const groupRequestParticipantsList = async (jid: string) => {
		const result = await groupQuery(jid, 'get', [{ tag: 'membership_approval_requests', attrs: {} }])
		const node = getBinaryNodeChild(result, 'membership_approval_requests')
		const participants = getBinaryNodeChildren(node, 'membership_approval_request')
		learnUsernames(getJoinRequestUsernames(participants))
		return participants.map(v => v.attrs)
	}

	const updateGroupProperty = async (jid: string, update: Record<string, unknown>) => {
		const result = await executeWMexQuery<{ id?: string; state?: string } | null>(
			{
				group_id: jid,
				update
			},
			QueryIds.GROUP_UPDATE_PROPERTY,
			XWAPaths.xwa2_group_update_property,
			query,
			generateMessageTag
		)
		// WAWebMexUpdateGroupPropertyJob: any state other than ACTIVE is a failure
		if (result?.state && result.state !== 'ACTIVE') {
			throw new Boom(`group property update failed, group is in ${result.state} state`, {
				statusCode: 405,
				data: result
			})
		}
	}

	const acceptCode = (code: string) => groupQuery('@g.us', 'set', [{ tag: 'invite', attrs: { code } }])

	return Object.assign(sock, {
		groupMetadata,
		groupMetadataBatch,
		groupCreate: async (subject: string, participants: string[], options: GroupCreateOptions = {}) => {
			const key = generateMessageIDV2()
			const content = await participantNodesWithTcTokens(
				sock,
				participants,
				serverProps.privacyTokenOnGroupCreate,
				logger
			)
			if (options.description)
				content.push({
					tag: 'description',
					attrs: { id: generateMessageIDV2() },
					content: [{ tag: 'body', attrs: {}, content: Buffer.from(options.description) }]
				})
			if (options.restrict) content.push({ tag: 'locked', attrs: {} })
			if (options.announce) content.push({ tag: 'announcement', attrs: {} })
			if (options.ephemeralDuration !== undefined) {
				if (!Number.isSafeInteger(options.ephemeralDuration) || options.ephemeralDuration < 0)
					throw new Boom('Invalid disappearing message duration', { statusCode: 400 })
				if (options.ephemeralDuration)
					content.push({ tag: 'ephemeral', attrs: { expiration: String(options.ephemeralDuration) } })
			}

			if (options.joinApprovalMode !== undefined)
				content.push({
					tag: 'membership_approval_mode',
					attrs: {},
					content: [{ tag: 'group_join', attrs: { state: options.joinApprovalMode ? 'on' : 'off' } }]
				})
			if (options.memberAddMode) content.push({ tag: 'member_add_mode', attrs: {}, content: options.memberAddMode })
			if (options.memberLinkMode) content.push({ tag: 'member_link_mode', attrs: {}, content: options.memberLinkMode })
			if (options.memberShareGroupHistoryMode) {
				content.push({
					tag: 'member_share_group_history_mode',
					attrs: {},
					content: options.memberShareGroupHistoryMode
				})
			}

			const result = await groupQuery('@g.us', 'set', [
				{
					tag: 'create',
					attrs: {
						subject,
						key
					},
					content
				}
			])
			const metadata = extractGroupMetadata(result)
			learnUsernames(getGroupMetadataUsernames(metadata))
			await storeLidMappings(collectGroupMetadataLidMappings(metadata))
			return metadata
		},
		groupLeave: async (id: string) => {
			await groupQuery('@g.us', 'set', [
				{
					tag: 'leave',
					attrs: {},
					content: [{ tag: 'group', attrs: { id } }]
				}
			])
		},
		groupUpdateSubject: async (jid: string, subject: string) => {
			await groupQuery(jid, 'set', [
				{
					tag: 'subject',
					attrs: {},
					content: Buffer.from(subject, 'utf-8')
				}
			])
		},
		groupRequestParticipantsList,
		/** List applicants, including who requested each addition and when. */
		groupMembershipRequests: async (jid: string): Promise<GroupMembershipRequest[]> => {
			const requests = await groupRequestParticipantsList(jid)
			return requests.map(attrs => {
				const method = attrs.request_method
				const requestTime = Number(attrs.request_time)
				if (!attrs.jid || !Number.isSafeInteger(requestTime) || requestTime < 0) {
					throw new Boom('Invalid membership request', { statusCode: 502 })
				}

				return {
					jid: attrs.jid,
					...(attrs.phone_number ? { phoneNumber: attrs.phone_number } : {}),
					...(attrs.username ? { username: attrs.username } : {}),
					addedBy: attrs.requestor || attrs.jid,
					addedByPn: attrs.requestor_pn,
					addedByUsername: attrs.requestor_username,
					parentGroupJid: attrs.parent_group_jid,
					requestTime,
					method:
						method === 'invite_link' || method === 'linked_group_join' || method === 'non_admin_add'
							? method
							: undefined
				}
			})
		},
		/** Withdraw pending applications and return the status of each applicant in WhatsApp's answer. */
		groupCancelMembershipRequests: async (jid: string, participants: string[]) => {
			if (!participants.length) throw new Boom('participants must not be empty', { statusCode: 400 })
			const result = await groupQuery(jid, 'set', [
				{
					tag: 'cancel_membership_requests',
					attrs: {},
					content: participants.map(jid => ({ tag: 'participant', attrs: { jid } }))
				}
			])
			const affected = getBinaryNodeChildren(getBinaryNodeChild(result, 'cancel_membership_requests'), 'participant')
			if (!affected.length) throw new Boom('Missing cancellation results', { statusCode: 502 })
			const updates = affected.map(({ attrs }) => {
				if (!attrs.jid) throw new Boom('Missing applicant', { statusCode: 502 })
				return {
					jid: attrs.jid,
					status: attrs.error || '200',
					...(attrs.phone_number ? { phoneNumber: attrs.phone_number } : {}),
					...(attrs.username ? { username: attrs.username } : {})
				}
			})
			learnUsernames(getParticipantUsernames(affected))
			return updates
		},
		groupRequestParticipantsUpdate: async (jid: string, participants: string[], action: 'approve' | 'reject') => {
			const result = await groupQuery(jid, 'set', [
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
		groupParticipantsUpdate: async (
			jid: string,
			participants: string[],
			action: ParticipantAction
		): Promise<ParticipantUpdateResult[]> => {
			const result = await groupQuery(jid, 'set', [
				{
					tag: action,
					attrs: {},
					content: await participantNodesWithTcTokens(
						sock,
						participants,
						action === 'add' && serverProps.privacyTokenOnGroupAdd,
						logger
					)
				}
			])
			const node = getBinaryNodeChild(result, action)
			const participantsAffected = getBinaryNodeChildren(node, 'participant')
			learnUsernames(getParticipantUsernames(participantsAffected))
			// in LID groups `jid` is the participant's LID; WASmaxInGroupsPhoneNumberMixin reads the
			// PN from `phone_number` on every add/remove/promote/demote result
			const lidMappings: LIDMapping[] = []
			const updates = participantsAffected.map(p => {
				addLIDMapping(lidMappings, p.attrs.jid, p.attrs.phone_number)
				addLIDMapping(lidMappings, p.attrs.jid, p.attrs.lid)
				const request =
					action === 'add' && p.attrs.error === '421' ? getBinaryNodeChild(p, 'membership_approval_request') : undefined
				const invite = action === 'add' && p.attrs.error === '403' && getBinaryNodeChild(p, 'add_request')
				return {
					status: p.attrs.error || '200',
					jid: p.attrs.jid,
					...(p.attrs.phone_number ? { phoneNumber: p.attrs.phone_number } : {}),
					...(invite ? { addOutcome: 'invite_required' as const } : {}),
					...(request?.attrs.error
						? { requestError: request.attrs.error }
						: request
							? { addOutcome: 'pending' as const }
							: {}),
					content: p
				}
			})
			await storeLidMappings(lidMappings)
			return updates
		},
		groupUpdateDescription: async (jid: string, description?: string) => {
			const metadata = await groupMetadata(jid)
			const prev = metadata.descId ?? null

			await groupQuery(jid, 'set', [
				{
					tag: 'description',
					attrs: {
						...(description ? { id: generateMessageIDV2() } : { delete: 'true' }),
						...(prev ? { prev } : {})
					},
					content: description ? [{ tag: 'body', attrs: {}, content: Buffer.from(description, 'utf-8') }] : undefined
				}
			])
		},
		groupInviteCode: async (jid: string) => {
			const result = await groupQuery(jid, 'get', [{ tag: 'invite', attrs: {} }])
			const inviteNode = getBinaryNodeChild(result, 'invite')
			return inviteNode?.attrs.code
		},
		groupRevokeInvite: async (jid: string) => {
			const result = await groupQuery(jid, 'set', [{ tag: 'invite', attrs: {} }])
			const inviteNode = getBinaryNodeChild(result, 'invite')
			return inviteNode?.attrs.code
		},
		/** Use an invite link and check whether an admin still needs to approve you. */
		groupJoinByCode: async (code: string): Promise<GroupJoinResult> => {
			const result = await acceptCode(code)
			const pending = getBinaryNodeChild(result, 'membership_approval_request')
			const jid = (pending ?? getBinaryNodeChild(result, 'group'))?.attrs.jid
			if (!jid || !isJidGroup(jid)) throw new Boom('Missing group in invite response', { statusCode: 502 })
			return { jid, outcome: pending ? 'pending' : 'joined' }
		},
		groupAcceptInvite: async (code: string) => {
			const results = await acceptCode(code)
			// WAWebGroupInviteJob: w:g2 returns <group jid/> or <membership_approval_request jid/>
			const result = getBinaryNodeChild(results, 'group') || getBinaryNodeChild(results, 'membership_approval_request')
			return result?.attrs.jid
		},

		/**
		 * revoke a v4 invite for someone
		 * @param groupJid group jid
		 * @param invitedJid jid of person you invited
		 * @returns true if successful
		 */
		groupRevokeInviteV4: async (groupJid: string, invitedJid: string) => {
			const result = await groupQuery(groupJid, 'set', [
				{ tag: 'revoke', attrs: {}, content: [{ tag: 'participant', attrs: { jid: invitedJid } }] }
			])
			const revokeNode = getBinaryNodeChild(result, 'revoke')
			const participants = getBinaryNodeChildren(revokeNode, 'participant')
			if (participants.length) {
				learnUsernames(getParticipantUsernames(participants))
				return participants.every(p => !p.attrs.error)
			}

			return !!result
		},

		/**
		 * accept a GroupInviteMessage
		 * @param key the key of the invite message, or optionally only provide the jid of the person who sent the invite
		 * @param inviteMessage the message to accept
		 */
		groupAcceptInviteV4: ev.createBufferedFunction(
			async (key: string | WAMessageKey, inviteMessage: proto.Message.IGroupInviteMessage) =>
				(await acceptPrivateInvite(inviteMessage, key, true)).from
		),
		/** Accept a private invite and check whether an admin still needs to approve you. */
		groupJoinByInvite: ev.createBufferedFunction(
			async (invite: proto.Message.IGroupInviteMessage, key: string | WAMessageKey): Promise<GroupJoinResult> => {
				const { jid, pending } = await acceptPrivateInvite(invite, key, false).catch(inviteError)
				return { jid, outcome: pending ? 'pending' : 'joined' }
			}
		),
		/** Look up the invite picture without joining or fetching its bytes. */
		groupInvitePicture: async (source: GroupInvitePictureSource, type: 'preview' | 'image' = 'preview') => {
			const picture = { type, query: 'url' }
			let result: BinaryNode
			if ('invite' in source) {
				const { jid, attrs } = privateInvite(source.invite, source.inviter)
				result = await query({
					tag: 'iq',
					attrs: { to: S_WHATSAPP_NET, target: jid, type: 'get', xmlns: 'w:profile:picture' },
					content: [{ tag: 'picture', attrs: picture, content: [{ tag: 'add_request', attrs }] }]
				}).catch(inviteError)
			} else {
				if (!source.jid || !source.code) throw new Boom('Incomplete group invitation', { statusCode: 400 })
				result = await groupQuery(source.jid, 'get', [
					{ tag: 'picture', attrs: { ...picture, invite: source.code } }
				]).catch(inviteError)
			}

			return getBinaryNodeChild(result, 'picture')?.attrs.url
		},
		/** Preview a private invitation without accepting it. Expired invitations fail with status 410. */
		groupGetInviteInfoV4: async (invite: proto.Message.IGroupInviteMessage, inviter: string) => {
			const { jid, attrs } = privateInvite(invite, inviter)
			const result = await groupQuery(jid, 'get', [
				{ tag: 'query', attrs: {}, content: [{ tag: 'add_request', attrs }] }
			]).catch(inviteError)
			const metadata = extractGroupMetadata(result)
			learnUsernames(getGroupMetadataUsernames(metadata))
			await storeLidMappings(collectGroupMetadataLidMappings(metadata))
			return metadata
		},
		groupGetInviteInfo: async (code: string) => {
			const results = await groupQuery('@g.us', 'get', [{ tag: 'invite', attrs: { code } }])
			const metadata = extractGroupMetadata(results)
			learnUsernames(getGroupMetadataUsernames(metadata))
			await storeLidMappings(collectGroupMetadataLidMappings(metadata))
			return metadata
		},
		groupToggleEphemeral: async (jid: string, ephemeralExpiration: number) => {
			const content: BinaryNode = ephemeralExpiration
				? { tag: 'ephemeral', attrs: { expiration: ephemeralExpiration.toString() } }
				: { tag: 'not_ephemeral', attrs: {} }
			await groupQuery(jid, 'set', [content])
		},
		groupSettingUpdate: async (jid: string, setting: 'announcement' | 'not_announcement' | 'locked' | 'unlocked') => {
			await groupQuery(jid, 'set', [{ tag: setting, attrs: {} }])
		},
		/** Set the invite link permission. */
		groupMemberLinkMode: (jid: string, mode: GroupMemberLinkMode) =>
			updateGroupProperty(jid, { member_link_mode: mode === 'all_member_link' ? 'ALL_MEMBER_LINK' : 'ADMIN_LINK' }),
		/** Set the restriction on frequently forwarded messages. */
		groupRestrictForwarded: async (jid: string, enabled: boolean) => {
			await groupQuery(jid, 'set', [
				{ tag: enabled ? 'no_frequently_forwarded' : 'frequently_forwarded_ok', attrs: {} }
			])
		},
		groupMemberAddMode: async (jid: string, mode: 'admin_add' | 'all_member_add') => {
			await groupQuery(jid, 'set', [{ tag: 'member_add_mode', attrs: {}, content: mode }])
		},
		groupAllowAdminReports: async (jid: string, allow: boolean) => {
			await groupQuery(jid, 'set', [{ tag: allow ? 'allow_admin_reports' : 'not_allow_admin_reports', attrs: {} }])
		},
		/** Fetches the messages members reported to the group admins. */
		groupFetchAdminReports: async (jid: string): Promise<GroupAdminReport[]> => {
			const result = await groupQuery(jid, 'get', [{ tag: 'reports', attrs: {} }])
			return extractGroupAdminReports(result)
		},
		/** Reports a group message to the group admins. */
		groupReportMessageToAdmins: async (jid: string, messageId: string) => {
			if (!messageId) {
				throw new Boom('messageId is required', { statusCode: 400 })
			}

			await groupQuery(jid, 'set', [
				{ tag: 'reports', attrs: {}, content: [{ tag: 'report', attrs: { message_id: messageId } }] }
			])
		},
		/**
		 * Sets who may send the recent message history to new members.
		 * WA Web changes this with the MEX mutation WAWebMexUpdateGroupPropertyJobMutation.
		 */
		groupMemberShareHistoryMode: async (jid: string, mode: 'admin_share' | 'all_member_share') => {
			await updateGroupProperty(jid, {
				member_share_group_history_mode: mode === 'all_member_share' ? 'ALL_MEMBER_SHARE' : 'ADMIN_SHARE'
			})
		},
		groupJoinApprovalMode: async (jid: string, mode: 'on' | 'off') => {
			await groupQuery(jid, 'set', [
				{ tag: 'membership_approval_mode', attrs: {}, content: [{ tag: 'group_join', attrs: { state: mode } }] }
			])
		},
		groupFetchAllParticipating
	})
}

export const extractGroupMetadata = (result: BinaryNode) => {
	const group = getBinaryNodeChild(result, 'group')
	if (!group) {
		// Mirror WAWeb: surface server/client errors with their code+text instead of crashing.
		const errorNode = getBinaryNodeChild(result, 'error')
		if (errorNode) {
			const code = errorNode.attrs.code ? +errorNode.attrs.code : 500
			const text = errorNode.attrs.text || 'group metadata query failed'
			throw new Boom(text, { statusCode: code, data: errorNode })
		}

		throw new Boom('Invalid group metadata response: missing <group> node', { data: result })
	}

	const { attrs } = group
	if (!attrs.id) {
		throw new Boom('Invalid group metadata response: missing group id', { data: group })
	}

	const descChild = getBinaryNodeChild(group, 'description')
	let desc: string | undefined
	let descId: string | undefined
	let descOwner: string | undefined
	let descOwnerPn: string | undefined
	let descOwnerUsername: string | undefined
	let descTime: number | undefined
	if (descChild) {
		desc = getBinaryNodeChildString(descChild, 'body')
		descOwner = descChild.attrs.participant ? jidNormalizedUser(descChild.attrs.participant) : undefined
		descOwnerPn = descChild.attrs.participant_pn ? jidNormalizedUser(descChild.attrs.participant_pn) : undefined
		descOwnerUsername = descChild.attrs.participant_username || undefined
		descTime = descChild.attrs.t ? +descChild.attrs.t : undefined
		descId = descChild.attrs.id
	}

	const groupId = attrs.id.includes('@') ? attrs.id : jidEncode(attrs.id, 'g.us')
	const ephemeral = getBinaryNodeChild(group, 'ephemeral')
	const eph = ephemeral?.attrs.expiration
	const linkedParent = getBinaryNodeChild(group, 'linked_parent')
	const participants = getBinaryNodeChildren(group, 'participant')
	const memberLinkMode = getBinaryNodeChildString(group, 'member_link_mode')
	const parent = getBinaryNodeChild(group, 'parent')
	const growth = getBinaryNodeChild(group, 'growth_locked')?.attrs
	const trigger = ephemeral?.attrs.trigger
	const memberAddMode = getBinaryNodeChildString(group, 'member_add_mode') === 'all_member_add'
	const memberShareGroupHistoryMode = getBinaryNodeChildString(group, 'member_share_group_history_mode') as
		| GroupMemberShareHistoryMode
		| undefined
	const metadata: GroupMetadata = {
		id: groupId,
		notify: attrs.notify,
		addressingMode: attrs.addressing_mode === 'lid' ? WAMessageAddressingMode.LID : WAMessageAddressingMode.PN,
		subject: attrs.subject!,
		subjectOwner: attrs.s_o,
		subjectOwnerPn: attrs.s_o_pn,
		subjectOwnerUsername: attrs.s_o_username,
		subjectTime: attrs.s_t ? +attrs.s_t : undefined,
		size: attrs.size ? +attrs.size : participants.length,
		creation: attrs.creation ? +attrs.creation : undefined,
		owner: attrs.creator ? jidNormalizedUser(attrs.creator) : undefined,
		ownerPn: attrs.creator_pn ? jidNormalizedUser(attrs.creator_pn) : undefined,
		ownerUsername: attrs.creator_username || undefined,
		owner_country_code: attrs.creator_country_code,
		desc,
		descId,
		descOwner,
		descOwnerPn,
		descOwnerUsername,
		descTime,
		linkedParent: linkedParent?.attrs.jid || undefined,
		linkedParentSubject: linkedParent?.attrs.subject,
		...(getBinaryNodeChild(group, 'membership_approval_request') ? { joinRequestPending: true } : {}),
		restrict: !!getBinaryNodeChild(group, 'locked'),
		announce: !!getBinaryNodeChild(group, 'announcement'),
		allowAdminReports: !!getBinaryNodeChild(group, 'allow_admin_reports'),
		isCommunity: !!parent,
		subgroupCount: parent?.attrs.num_sub_groups ? Number(parent.attrs.num_sub_groups) : undefined,
		defaultJoinApproval: parent?.attrs.default_membership_approval_mode
			? parent.attrs.default_membership_approval_mode === 'request_required'
			: undefined,
		missingParticipantIdentification: !!getBinaryNodeChild(group, 'missing_participant_identification'),
		...(getBinaryNodeChild(group, 'group_join_context') ? { groupJoinContext: true } : {}),
		isCommunityAnnounce: !!getBinaryNodeChild(group, 'default_sub_group'),
		suspended: !!getBinaryNodeChild(group, 'suspended'),
		joinApprovalMode: !!getBinaryNodeChild(group, 'membership_approval_mode'),
		memberAddMode,
		memberLinkMode:
			memberLinkMode === 'admin_link' || memberLinkMode === 'all_member_link' ? memberLinkMode : undefined,
		noFrequentlyForwarded: !!getBinaryNodeChild(group, 'no_frequently_forwarded'),
		allowNonAdminSubGroupCreation: !!getBinaryNodeChild(group, 'allow_non_admin_sub_group_creation'),
		hiddenGroup: !!getBinaryNodeChild(group, 'hidden_group'),
		isGeneralChat: !!getBinaryNodeChild(group, 'general_chat'),
		autoAddDisabled: !!getBinaryNodeChild(group, 'auto_add_disabled'),
		groupSafetyCheck: !!getBinaryNodeChild(group, 'group_safety_check'),
		growthLock: growth?.type && growth.expiration ? { type: growth.type, expiration: Number(growth.expiration) } : null,
		ephemeralTrigger: trigger ? Number(trigger) : undefined,
		...(memberShareGroupHistoryMode ? { memberShareGroupHistoryMode } : {}),
		participants: participants.map(({ attrs }) => {
			const jid = attrs.jid!
			const lid = isLidJid(jid)
			const member: GroupParticipant = {
				id: jid,
				phoneNumber: lid && isPnJid(attrs.phone_number) ? attrs.phone_number : undefined,
				lid: !lid && isPnJid(jid) && isLidJid(attrs.lid) ? attrs.lid : undefined,
				username: attrs.participant_username || attrs.username || undefined,
				admin: (attrs.type || null) as GroupParticipant['admin']
			}
			if (attrs.error) member.error = attrs.error
			if (attrs.join_time) member.joinTime = Number(attrs.join_time)
			if (attrs.group_history_sent === 'true') member.historySentState = 'HISTORY_SENT'
			else if (attrs.group_history_sent === 'false') member.historySentState = 'HISTORY_NOT_SENT'
			return member
		}),
		ephemeralDuration: eph ? +eph : undefined
	}
	return metadata
}

export const extractGroupAdminReports = (result: BinaryNode): GroupAdminReport[] => {
	const reportsNode = getBinaryNodeChild(result, 'reports')
	if (!reportsNode) {
		return []
	}

	return getBinaryNodeChildren(reportsNode, 'report')
		.filter(node => node.attrs.message_id)
		.map(node => ({
			messageId: node.attrs.message_id!,
			reporters: getBinaryNodeChildren(node, 'reporter')
				.filter(child => child.attrs.jid)
				.map(child => ({
					jid: child.attrs.jid!,
					timestamp: Number(child.attrs.timestamp) || 0
				}))
		}))
}

export type GroupsSocket = ReturnType<typeof makeGroupsSocket>
