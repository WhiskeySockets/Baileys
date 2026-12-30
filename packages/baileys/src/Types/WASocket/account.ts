import type { proto } from 'protococktail'
import type { AccountDisclosure } from '../AccountNotice'
import type {
	PrivacyExceptions,
	WAPrivacyCallValue,
	WAPrivacyExceptionCategory,
	WAPrivacyGroupAddValue,
	WAPrivacyMessagesValue,
	WAPrivacyOnlineValue,
	WAPrivacyValue,
	WAReadReceiptsValue
} from '../Chat'
import type { WAMediaUpload } from '../Message'
import type { UsernameAvailability, UsernameInfo } from '../Username'

/**
 * Your own profile, username and privacy settings.
 *
 * @see https://baileys.wiki/features/profile
 */
export type WASocketAccount = {
	/**
	 * Changes the name people see when you aren't in their contacts.
	 *
	 * @param name - the new name
	 */
	updateProfileName: (name: string) => Promise<void>

	/**
	 * Changes your About.
	 *
	 * @param status - the text; an empty string clears it
	 * @param options - an emoji, and how many seconds until it disappears (never, by default)
	 * @throws `Boom` 400 for an invalid duration, or if WhatsApp refuses the change
	 */
	updateProfileStatus: (status: string, options?: { emoji?: string; duration?: number }) => Promise<void>

	/**
	 * Changes your profile picture, or a group's. Needs `sharp` or `jimp` installed.
	 *
	 * @param jid - your own JID, or the group
	 * @param content - the image
	 * @param dimensions - the size to scale it to; 640×640 by default
	 *
	 * @example
	 * ```ts
	 * await sock.updateProfilePicture(sock.user!.id, { url: './me.jpg' })
	 * ```
	 */
	updateProfilePicture: (
		jid: string,
		content: WAMediaUpload,
		dimensions?: { width: number; height: number }
	) => Promise<void>

	/**
	 * Removes your profile picture, or a group's.
	 *
	 * @param jid - your own JID, or the group
	 */
	removeProfilePicture: (jid: string) => Promise<void>

	/**
	 * Reads your own username.
	 *
	 * @returns the username, whether it is active or only reserved, and its key; all `null` if you have none
	 * @see https://baileys.wiki/features/usernames
	 */
	getUsername: () => Promise<UsernameInfo>

	/**
	 * Sets or changes your username.
	 *
	 * @param username - the username, with or without `@`
	 * @throws `Boom` 400 if it isn't a valid username, or with a {@link UsernameErrorCode} when WhatsApp refuses it
	 */
	setUsername: (username: string) => Promise<void>

	/** Removes your username. */
	removeUsername: () => Promise<void>

	/**
	 * Checks whether you can take a username.
	 *
	 * @param username - the username, with or without `@`
	 * @returns whether it is free, and suggestions if it isn't
	 * @throws `Boom` 400 if it isn't a valid username
	 */
	checkUsernameAvailability: (username: string) => Promise<UsernameAvailability>

	/**
	 * Sets the key people must enter to start a chat with you by username.
	 *
	 * @param key - 4 digits, or 6 uppercase letters and digits
	 * @throws `Boom` 400 if the key has another format
	 */
	setUsernameKey: (key: string) => Promise<void>

	/** Removes the username key, so anyone with your username can start a chat with you. */
	removeUsernameKey: () => Promise<void>

	/**
	 * Reads all your privacy settings. The answer is reused until you ask again with `force`.
	 *
	 * @param force - ask WhatsApp even if the settings were read before
	 * @returns the settings by WhatsApp's names: `last`, `online`, `profile`, `status`, `readreceipts`, `groupadd`,
	 * `calladd`, `messages` and others
	 */
	fetchPrivacySettings: (force?: boolean) => Promise<{ [setting: string]: string }>

	/**
	 * Lists the people a privacy setting leaves out with "My contacts except…". The list exists even while the
	 * setting has another value.
	 *
	 * @param category - the setting: `'last'` for last seen, `'profile'` for your picture, `'status'` for your About,
	 * `'groupadd'` for who can add you to groups
	 * @returns the list. Pass it to `updatePrivacyExceptions()` to change it
	 *
	 * @example
	 * ```ts
	 * const { users } = await sock.fetchPrivacyExceptions('last')
	 * console.log(users.map(user => user.id))
	 * ```
	 */
	fetchPrivacyExceptions: (category: WAPrivacyExceptionCategory) => Promise<PrivacyExceptions>

	/**
	 * Adds or removes people a privacy setting leaves out, and sets it to "My contacts except…". Nobody else on the
	 * list changes. WhatsApp refuses the change if another device changed the list after you read it.
	 *
	 * @param current - the list from `fetchPrivacyExceptions()`, or from the last change
	 * @param changes - the people to add and to remove, by LID or phone number JID
	 * @returns the new list. Pass it to the next change
	 * @throws `Boom` 409 if the list changed on another device. Nothing was saved: read it again and retry
	 * @throws `Boom` 400 if a JID isn't a person's, or if someone is both added and removed
	 *
	 * @example
	 * ```ts
	 * const current = await sock.fetchPrivacyExceptions('profile')
	 * await sock.updatePrivacyExceptions(current, { add: ['12345678901@s.whatsapp.net'] })
	 * ```
	 */
	updatePrivacyExceptions: (
		current: PrivacyExceptions,
		changes: { add?: string[]; remove?: string[] }
	) => Promise<PrivacyExceptions>

	/**
	 * Sets who sees when you were last online.
	 *
	 * @param value - who can see it; `'contact_blacklist'` means your contacts except the ones you excluded
	 */
	updateLastSeenPrivacy: (value: WAPrivacyValue) => Promise<void>

	/**
	 * Sets who sees when you are online.
	 *
	 * @param value - `'all'` for everyone, `'match_last_seen'` for the people who see your last seen
	 */
	updateOnlinePrivacy: (value: WAPrivacyOnlineValue) => Promise<void>

	/**
	 * Sets who sees your profile picture.
	 *
	 * @param value - who can see it; `'contact_blacklist'` means your contacts except the ones you excluded
	 */
	updateProfilePicturePrivacy: (value: WAPrivacyValue) => Promise<void>

	/**
	 * Sets who sees your About. It doesn't change who sees the statuses you post.
	 *
	 * @param value - who can see it; `'contact_blacklist'` means your contacts except the ones you excluded
	 */
	updateStatusPrivacy: (value: WAPrivacyValue) => Promise<void>

	/**
	 * Turns blue ticks on or off. Without them you don't see other people's either.
	 *
	 * @param value - `'all'` for on, `'none'` for off
	 */
	updateReadReceiptsPrivacy: (value: WAReadReceiptsValue) => Promise<void>

	/**
	 * Sets who can add you to groups.
	 *
	 * @param value - who can add you; `'contact_blacklist'` means your contacts except the ones you excluded
	 */
	updateGroupsAddPrivacy: (value: WAPrivacyGroupAddValue) => Promise<void>

	/**
	 * Sets who can call you.
	 *
	 * @param value - `'all'` for everyone, `'known'` to silence unknown callers
	 */
	updateCallPrivacy: (value: WAPrivacyCallValue) => Promise<void>

	/**
	 * Sets who can start a chat with you.
	 *
	 * @param value - `'all'` for everyone, `'contacts'` for your contacts only
	 */
	updateMessagesPrivacy: (value: WAPrivacyMessagesValue) => Promise<void>

	/**
	 * Turns WhatsApp's link previews setting off or on for the account. It doesn't change the previews
	 * Baileys makes when you send a link.
	 *
	 * @param isPreviewsDisabled - `true` to turn previews off
	 */
	updateDisableLinkPreviewsPrivacy: (isPreviewsDisabled: boolean) => Promise<void>

	/**
	 * Mutes or unmutes the statuses of a person or group on all your devices. Notifications of the chat don't change.
	 *
	 * @param jid - the person's phone number JID or LID, or the group's JID
	 * @param muted - true to mute or false to unmute
	 */
	updateStatusMute: (jid: string, muted: boolean) => Promise<void>

	/**
	 * Replaces the account's status audience: who sees the statuses you post from your phone, and your custom lists.
	 * Lists you leave out are deleted, so change the last value `settings.update` gave you with
	 * `setting: 'statusPrivacy'` and pass all of it back.
	 *
	 * @param setting - the whole setting
	 * @throws `Boom` 400 if `mode` is missing, a list has no `listId`, or no list is selected for a list mode
	 * @throws `Boom` 409 if another device just changed the setting, or if the settings could not be synced first.
	 * Nothing is saved: apply your change to the last `settings.update` value and try again
	 * @see https://baileys.wiki/features/broadcasts-stories
	 */
	updateStatusAudience: (setting: proto.SyncActionValue.IStatusPrivacyAction) => Promise<void>

	/**
	 * Sets how long messages last in new chats.
	 *
	 * @param duration - in seconds, for example `604800` for 7 days; `0` turns it off
	 */
	updateDefaultDisappearingMode: (duration: number) => Promise<void>

	/**
	 * Asks WhatsApp how long messages last in new chats. Also saves the answer in the credentials, as
	 * `accountSettings.defaultDisappearingMode`. Baileys does this on its own when another device changes it.
	 *
	 * @returns the timer in seconds, `0` for off, and when it was set, in Unix seconds
	 */
	fetchDefaultDisappearingMode: () => Promise<{ duration: number; timestamp: number }>

	/**
	 * Lists WhatsApp's own notices that apply to the account, such as new terms, and how far each got. It only reads
	 * them: it doesn't accept or dismiss anything.
	 *
	 * @returns the notices
	 */
	fetchAccountDisclosures: () => Promise<AccountDisclosure[]>
}
