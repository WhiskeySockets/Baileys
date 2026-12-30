import { Boom } from '@hapi/boom'
import type { NewsletterCreateResponse, SocketConfig, WAMediaUpload } from '../Types'
import type { NewsletterMetadata, NewsletterUpdate } from '../Types'
import { QueryIds, XWAPaths } from '../Types'
import { generateMessageIDV2 } from '../Utils/generics'
import { generateProfilePicture } from '../Utils/messages-media'
import { type BinaryNode, getBinaryNodeChild, S_WHATSAPP_NET } from '../WABinary'
import { makeGroupsSocket } from './groups'
import { executeWMexQuery as genericExecuteWMexQuery } from './mex'

/** The parts of an XWA2Newsletter reply the parsed top-level fields are read from */
type RawNewsletter = {
	id: string
	thread_metadata?: {
		creation_time?: string | null
		description?: { text?: string | null } | null
		invite?: string | null
		name?: { text?: string | null } | null
		picture?: { direct_path?: string | null; id?: string | null } | null
		subscribers_count?: string | null
		verification?: 'VERIFIED' | 'UNVERIFIED' | null
	} | null
	viewer_metadata?: {
		mute?: 'ON' | 'OFF' | null
		settings?: { type: string; value: string }[] | null
	} | null
}

/** Reads the top-level metadata fields out of the nested objects WhatsApp replies with (WAWebMexNewsletterParseUtils) */
const parseNewsletterFields = ({ id, thread_metadata: thread, viewer_metadata: viewer }: RawNewsletter) => {
	// muting a channel is the MUTE_ADMIN_ACTIVITY setting; older replies have a `mute` field instead
	const mute = viewer?.mute ?? viewer?.settings?.find(({ type }) => type === 'MUTE_ADMIN_ACTIVITY')?.value
	return {
		id,
		name: thread?.name?.text ?? '',
		creation_time: thread?.creation_time ? parseInt(thread.creation_time, 10) : undefined,
		description: thread?.description?.text ?? undefined,
		invite: thread?.invite ?? undefined,
		subscribers: thread?.subscribers_count ? parseInt(thread.subscribers_count, 10) : undefined,
		verification: thread?.verification ?? undefined,
		// a channel without a picture comes back with `picture: null`
		picture: thread?.picture
			? {
					id: thread.picture.id ?? undefined,
					directPath: thread.picture.direct_path ?? undefined
				}
			: undefined,
		mute_state: mute === 'ON' || mute === 'OFF' ? mute : undefined
	} satisfies NewsletterMetadata
}

const parseNewsletterCreateResponse = (response: NewsletterCreateResponse | null): NewsletterMetadata => {
	if (!response?.id) {
		throw new Boom('Failed to create newsletter, the response has no id', { statusCode: 400, data: response })
	}

	return { owner: undefined, ...parseNewsletterFields(response) }
}

const parseNewsletterMetadata = (result: unknown): NewsletterMetadata | null => {
	if (typeof result !== 'object' || result === null) {
		return null
	}

	// the raw reply is kept next to the parsed fields, callers already read it
	if ('id' in result && typeof result.id === 'string') {
		return { ...result, ...parseNewsletterFields(result as RawNewsletter) }
	}

	if ('result' in result && typeof result.result === 'object' && result.result !== null && 'id' in result.result) {
		return { ...result.result, ...parseNewsletterFields(result.result as RawNewsletter) }
	}

	// invite lookups can come back with the newsletter nested under its GraphQL field name (#3174)
	for (const field of ['xwa2_newsletter', 'newsletter'] as const) {
		const nested = (result as Record<string, unknown>)[field]
		if (typeof nested === 'object' && nested !== null && 'id' in nested && typeof nested.id === 'string') {
			return { ...nested, ...parseNewsletterFields(nested as RawNewsletter) }
		}
	}

	return null
}

/** Accepts a whole https://whatsapp.com/channel/<code> link as well as the code */
const inviteCodeFromLink = (key: string) =>
	key.trim().replace(/^(?:https?:\/\/)?(?:www\.)?whatsapp\.com\/channel\/([^/?#]+).*$/i, '$1')

export const makeNewsletterSocket = (config: SocketConfig) => {
	const sock = makeGroupsSocket(config)
	const { authState, query, generateMessageTag } = sock

	const executeWMexQuery = <T>(variables: Record<string, unknown>, queryId: string, dataPath: string): Promise<T> => {
		return genericExecuteWMexQuery<T>(variables, queryId, dataPath, query, generateMessageTag)
	}

	const newsletterUpdate = async (jid: string, updates: NewsletterUpdate) => {
		const variables = {
			newsletter_id: jid,
			updates: {
				...updates,
				settings: null
			}
		}
		return executeWMexQuery(variables, QueryIds.UPDATE_METADATA, 'xwa2_newsletter_update')
	}

	const newsletterMetadata = async (type: 'invite' | 'jid', key: string) => {
		const variables = {
			fetch_creation_time: true,
			fetch_full_image: true,
			fetch_viewer_metadata: true,
			input: {
				key: type === 'invite' ? inviteCodeFromLink(key) : key,
				type: type.toUpperCase()
			}
		}
		const result = await executeWMexQuery<unknown>(variables, QueryIds.METADATA, XWAPaths.xwa2_newsletter_metadata)
		return parseNewsletterMetadata(result)
	}

	/** Muting a channel turns on its MUTE_ADMIN_ACTIVITY setting (WAWebNewsletterUpdateUserSettingJob) */
	const setNewsletterMuted = (jid: string, muted: boolean) => {
		return executeWMexQuery(
			{ input: { newsletter_id: jid, type: 'MUTE_ADMIN_ACTIVITY', value: muted ? 'ON' : 'OFF' } },
			QueryIds.NEWSLETTER_USER_SETTING,
			XWAPaths.xwa2_newsletter_update_user_setting
		)
	}

	return Object.assign(sock, {
		newsletterCreate: async (name: string, description?: string): Promise<NewsletterMetadata> => {
			const variables = {
				input: {
					name,
					description: description ?? null,
					picture: null
				}
			}
			const rawResponse = await executeWMexQuery<NewsletterCreateResponse | null>(
				variables,
				QueryIds.NEWSLETTER_CREATE,
				XWAPaths.xwa2_newsletter_create
			)
			return parseNewsletterCreateResponse(rawResponse)
		},

		newsletterUpdate,

		newsletterSubscribers: async (jid: string): Promise<{ subscribers: number }> => {
			const metadata = await newsletterMetadata('jid', jid)
			const subscribers = metadata?.subscribers
			if (subscribers === undefined || Number.isNaN(subscribers)) {
				throw new Boom('Failed to read newsletter subscribers, the response has no count', {
					statusCode: 400,
					data: metadata
				})
			}

			return { subscribers }
		},

		newsletterMetadata,

		newsletterFollow: (jid: string) => {
			return executeWMexQuery({ newsletter_id: jid }, QueryIds.FOLLOW, XWAPaths.xwa2_newsletter_join_v2)
		},

		newsletterUnfollow: (jid: string) => {
			return executeWMexQuery({ newsletter_id: jid }, QueryIds.UNFOLLOW, XWAPaths.xwa2_newsletter_leave_v2)
		},

		newsletterMute: (jid: string) => {
			return setNewsletterMuted(jid, true)
		},

		newsletterUnmute: (jid: string) => {
			return setNewsletterMuted(jid, false)
		},

		newsletterUpdateName: async (jid: string, name: string) => {
			return await newsletterUpdate(jid, { name })
		},

		newsletterUpdateDescription: async (jid: string, description: string) => {
			return await newsletterUpdate(jid, { description })
		},

		newsletterUpdatePicture: async (jid: string, content: WAMediaUpload) => {
			const { img } = await generateProfilePicture(content)
			return await newsletterUpdate(jid, { picture: img.toString('base64') })
		},

		newsletterRemovePicture: async (jid: string) => {
			return await newsletterUpdate(jid, { picture: '' })
		},

		newsletterReactMessage: async (jid: string, serverId: string, reaction?: string) => {
			// WASmaxMessagePublishNewsletterRPC expects a message stanza ID (WAWebMsgKey.newId), not an IQ tag,
			// and reports rejections on the <ack error="..."> attribute rather than an <error> child node.
			const result = await query({
				tag: 'message',
				attrs: {
					to: jid,
					...(reaction ? {} : { edit: '7' }),
					type: 'reaction',
					server_id: serverId,
					id: generateMessageIDV2(authState?.creds?.me?.id)
				},
				content: [
					{
						tag: 'reaction',
						attrs: reaction ? { code: reaction } : {}
					}
				]
			})
			if (result?.attrs?.error) {
				throw new Boom('Server rejected the newsletter reaction', {
					statusCode: Number(result.attrs.error) || 502,
					data: result
				})
			}
		},

		/**
		 * Fetches posts of a channel, the latest ones unless a cursor is given.
		 * @param after only posts after this server ID
		 * @param before only posts before this server ID
		 * @param since with a cursor, fetches the view and reaction counts that changed since
		 * this Unix timestamp (in seconds) instead of the posts
		 */
		newsletterFetchMessages: async (jid: string, count: number, since?: number, after?: number, before?: number) => {
			if (after && before) {
				throw new Boom('Pass either after or before, not both', { statusCode: 400 })
			}

			if (since && !after && !before) {
				throw new Boom('Fetching updates with since needs after or before', { statusCode: 400 })
			}

			const attrs: BinaryNode['attrs'] = { count: count.toString() }
			if (after) {
				attrs.after = after.toString()
			} else if (before) {
				attrs.before = before.toString()
			}

			// WhatsApp Web asks the server for posts (GetNewsletterMessagesRPC) and the channel
			// for updates (GetNewsletterMessageUpdatesRPC), which only answers with a cursor
			const isUpdates = typeof since === 'number' && !!(after || before)
			return query({
				tag: 'iq',
				attrs: {
					id: generateMessageTag(),
					type: 'get',
					xmlns: 'newsletter',
					to: isUpdates ? jid : S_WHATSAPP_NET
				},
				content: [
					isUpdates
						? { tag: 'message_updates', attrs: { ...attrs, since: since.toString() } }
						: { tag: 'messages', attrs: { ...attrs, type: 'jid', jid } }
				]
			})
		},

		subscribeNewsletterUpdates: async (jid: string): Promise<{ duration: string } | null> => {
			const result = await query({
				tag: 'iq',
				attrs: {
					id: generateMessageTag(),
					type: 'set',
					xmlns: 'newsletter',
					to: jid
				},
				content: [{ tag: 'live_updates', attrs: {}, content: [] }]
			})
			const liveUpdatesNode = getBinaryNodeChild(result, 'live_updates')
			const duration = liveUpdatesNode?.attrs?.duration
			return duration ? { duration: duration } : null
		},

		newsletterAdminCount: async (jid: string): Promise<number> => {
			const response = await executeWMexQuery<{ admin_count: number }>(
				{ newsletter_id: jid },
				QueryIds.NEWSLETTER_ADMIN_INFO,
				XWAPaths.xwa2_newsletter_admin_count
			)
			return response.admin_count
		},

		newsletterAdminCapabilities: async (): Promise<Record<string, string[]>> => {
			// null when the account manages no channel (WAWebMexFetchNewslettersAdminCapabilitiesJob)
			const channels = await executeWMexQuery<
				({ id?: string | null; capabilities?: (string | null)[] | null } | null)[] | null
			>({}, QueryIds.NEWSLETTERS_ADMIN_CAPABILITIES, XWAPaths.xwa2_newsletters_admin_capabilities)

			const capabilities: Record<string, string[]> = {}
			for (const channel of channels ?? []) {
				if (channel?.id) {
					capabilities[channel.id] = (channel.capabilities ?? []).filter(name => name !== null)
				}
			}

			return capabilities
		},

		newsletterChangeOwner: async (jid: string, newOwnerJid: string) => {
			await executeWMexQuery(
				{ newsletter_id: jid, user_id: newOwnerJid },
				QueryIds.NEWSLETTER_CHANGE_OWNER,
				XWAPaths.xwa2_newsletter_change_owner
			)
		},

		newsletterDemote: async (jid: string, userJid: string) => {
			await executeWMexQuery(
				{ newsletter_id: jid, user_id: userJid },
				QueryIds.NEWSLETTER_DEMOTE,
				XWAPaths.xwa2_newsletter_admin_demote
			)
		},

		newsletterDelete: async (jid: string) => {
			await executeWMexQuery({ newsletter_id: jid }, QueryIds.DELETE, XWAPaths.xwa2_newsletter_delete_v2)
		}
	})
}

export type NewsletterSocket = ReturnType<typeof makeNewsletterSocket>
