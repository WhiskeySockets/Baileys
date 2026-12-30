import type { BinaryNode } from '../../WABinary/types'
import type { WAMediaUpload } from '../Message'
import type { NewsletterMetadata, NewsletterUpdate } from '../Mex'

/**
 * Creating, following and managing channels. WhatsApp's protocol calls them newsletters, and their JIDs
 * end in `@newsletter`. Post to one with `sendMessage()`.
 *
 * Every method throws a `Boom` when WhatsApp refuses the request.
 *
 * @see https://baileys.wiki/features/newsletters
 */
export type WASocketNewsletters = {
	/**
	 * Creates a channel. You become its owner.
	 *
	 * @param name - the channel's name
	 * @param description - its description
	 * @returns the new channel
	 */
	newsletterCreate: (name: string, description?: string) => Promise<NewsletterMetadata>

	/**
	 * Fetches a channel's info. You don't have to follow it.
	 *
	 * @param type - `'jid'` to look it up by JID, `'invite'` by its link
	 * @param key - the JID, the link, or the code at the end of the link
	 * @returns the channel, or `null` if there is none
	 *
	 * @example
	 * ```ts
	 * const channel = await sock.newsletterMetadata('invite', 'https://whatsapp.com/channel/<code>')
	 * ```
	 */
	newsletterMetadata: (type: 'invite' | 'jid', key: string) => Promise<NewsletterMetadata | null>

	/**
	 * Counts a channel's followers.
	 *
	 * @param jid - the channel
	 * @returns the number of followers, as `subscribers`
	 */
	newsletterSubscribers: (jid: string) => Promise<{ subscribers: number }>

	/**
	 * Follows a channel.
	 *
	 * @param jid - the channel
	 * @returns WhatsApp's raw answer
	 */
	newsletterFollow: (jid: string) => Promise<unknown>

	/**
	 * Stops following a channel.
	 *
	 * @param jid - the channel
	 * @returns WhatsApp's raw answer
	 */
	newsletterUnfollow: (jid: string) => Promise<unknown>

	/**
	 * Mutes a channel's notifications.
	 *
	 * @param jid - the channel
	 * @returns WhatsApp's raw answer
	 */
	newsletterMute: (jid: string) => Promise<unknown>

	/**
	 * Turns a channel's notifications back on.
	 *
	 * @param jid - the channel
	 * @returns WhatsApp's raw answer
	 */
	newsletterUnmute: (jid: string) => Promise<unknown>

	/**
	 * Changes a channel's name, description and picture together.
	 *
	 * @param jid - the channel
	 * @param updates - what to change; `picture` is a base64 JPEG, or an empty string to remove it
	 * @returns WhatsApp's raw answer
	 */
	newsletterUpdate: (jid: string, updates: NewsletterUpdate) => Promise<unknown>

	/**
	 * Renames a channel.
	 *
	 * @param jid - the channel
	 * @param name - the new name
	 * @returns WhatsApp's raw answer
	 */
	newsletterUpdateName: (jid: string, name: string) => Promise<unknown>

	/**
	 * Changes a channel's description.
	 *
	 * @param jid - the channel
	 * @param description - the new description
	 * @returns WhatsApp's raw answer
	 */
	newsletterUpdateDescription: (jid: string, description: string) => Promise<unknown>

	/**
	 * Changes a channel's picture. Needs `sharp` or `jimp` installed.
	 *
	 * @param jid - the channel
	 * @param content - the image
	 * @returns WhatsApp's raw answer
	 */
	newsletterUpdatePicture: (jid: string, content: WAMediaUpload) => Promise<unknown>

	/**
	 * Removes a channel's picture.
	 *
	 * @param jid - the channel
	 * @returns WhatsApp's raw answer
	 */
	newsletterRemovePicture: (jid: string) => Promise<unknown>

	/**
	 * Reacts to a post.
	 *
	 * @param jid - the channel
	 * @param serverId - the post's server ID (`server_id` in its key), not its message ID
	 * @param reaction - an emoji; leave it out to remove your reaction
	 */
	newsletterReactMessage: (jid: string, serverId: string, reaction?: string) => Promise<void>

	/**
	 * Fetches a channel's posts, or the changes to their view and reaction counts.
	 *
	 * @param jid - the channel
	 * @param count - how many posts
	 * @param since - a Unix time in seconds. Fetches the counts that changed since then instead of posts;
	 * needs `after` or `before`
	 * @param after - only posts after this server ID
	 * @param before - only posts before this server ID
	 * @returns the raw stanza with the posts
	 * @throws `Boom` 400 for both `after` and `before`, or for `since` with neither
	 */
	newsletterFetchMessages: (
		jid: string,
		count: number,
		since?: number,
		after?: number,
		before?: number
	) => Promise<BinaryNode>

	/**
	 * Asks for live updates of a channel's reactions and views. They stop after a while, so subscribe
	 * again when `duration` has passed.
	 *
	 * @param jid - the channel
	 * @returns how long the updates last, in seconds, or `null` if WhatsApp didn't say
	 */
	subscribeNewsletterUpdates: (jid: string) => Promise<{ duration: string } | null>

	/**
	 * Counts a channel's admins.
	 *
	 * @param jid - the channel
	 * @returns the number of admins
	 */
	newsletterAdminCount: (jid: string) => Promise<number>

	/**
	 * Lists what you may do as an admin in each of your channels, with one request for all of them.
	 *
	 * WhatsApp adds capabilities over time, so expect names you don't know. A channel you don't manage is left out.
	 *
	 * @returns the names of the capabilities by channel JID, or an empty object if you manage no channel
	 *
	 * @example
	 * ```ts
	 * const capabilities = await sock.newsletterAdminCapabilities()
	 * for (const [jid, names] of Object.entries(capabilities)) {
	 * 	console.log(jid, names)
	 * }
	 * ```
	 */
	newsletterAdminCapabilities: () => Promise<Record<string, string[]>>

	/**
	 * Gives a channel to another admin.
	 *
	 * @param jid - the channel
	 * @param newOwnerJid - the new owner
	 */
	newsletterChangeOwner: (jid: string, newOwnerJid: string) => Promise<void>

	/**
	 * Takes away someone's admin role.
	 *
	 * @param jid - the channel
	 * @param userJid - the admin
	 */
	newsletterDemote: (jid: string, userJid: string) => Promise<void>

	/**
	 * Deletes a channel. This can't be undone.
	 *
	 * @param jid - the channel
	 */
	newsletterDelete: (jid: string) => Promise<void>
}
