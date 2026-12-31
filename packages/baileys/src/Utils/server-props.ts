import { PLACEHOLDER_MAX_AGE_SECONDS } from '../Defaults'
import type { AuthenticationCreds, ServerProps, TcTokenLifetime } from '../Types'
import { DEFAULT_TC_TOKEN_LIFETIME } from './tc-token-utils'

/** The numbers of the server settings Baileys uses. Some servers send their names instead. */
export const SERVER_PROP_CODES = new Map([
	['wa_nct_token_send_enabled', '24941'],
	['privacy_token_sending_on_all_1_on_1_messages', '10518'],
	['profile_scraping_privacy_token_in_photo_iq', '9666'],
	['lid_trusted_token_issue_to_lid', '14303'],
	['placeholder_message_resend_maximum_days_limit', '3639'],
	['username_contact_display', '4746'],
	['tctoken_duration', '865'],
	['tctoken_num_buckets', '909'],
	['tctoken_duration_sender', '996'],
	['tctoken_num_buckets_sender', '997'],
	['privacy_token_sending_on_group_create', '11261'],
	['privacy_token_sending_on_group_participant_add', '11262'],
	['web_usync_privacy_hints', '40287']
])
for (const code of [...SERVER_PROP_CODES.values()]) SERVER_PROP_CODES.set(code, code)

export type SavedServerProps = NonNullable<AuthenticationCreds['serverProps']>

/** The saved settings, unless another version of Baileys got newer ones without saving them. */
const currentServerProps = ({ serverProps: saved, lastPropHash }: AuthenticationCreds): SavedServerProps | undefined =>
	saved?.values && saved.hash === lastPropHash ? saved : undefined

/** The saved settings if none are missing, as after an update of Baileys. Only then can the server send just the changes. */
export const savedServerProps = (creds: AuthenticationCreds): SavedServerProps | undefined => {
	const saved = currentServerProps(creds)
	return saved && [...SERVER_PROP_CODES.values()].every(code => code in saved.values) ? saved : undefined
}

export const applyServerProps = (serverProps: ServerProps, values: SavedServerProps['values']) => {
	const flag = (code: string, current: boolean) => {
		const value = values[code]
		return typeof value === 'string' ? value === 'true' || value === '1' : current
	}

	const lifetime = (duration: string, buckets: string): TcTokenLifetime => {
		const positive = (code: string, fallback: number) => {
			const value = Number(values[code])
			return Number.isInteger(value) && value > 0 ? value : fallback
		}

		return {
			duration: positive(duration, DEFAULT_TC_TOKEN_LIFETIME.duration),
			buckets: positive(buckets, DEFAULT_TC_TOKEN_LIFETIME.buckets)
		}
	}

	serverProps.nctTokenSendEnabled = flag('24941', !!serverProps.nctTokenSendEnabled)
	serverProps.privacyTokenOn1to1 = flag('10518', serverProps.privacyTokenOn1to1)
	serverProps.profilePicPrivacyToken = flag('9666', serverProps.profilePicPrivacyToken)
	serverProps.lidTrustedTokenIssueToLid = flag('14303', serverProps.lidTrustedTokenIssueToLid)
	serverProps.usernameContactDisplay = flag('4746', serverProps.usernameContactDisplay)
	serverProps.privacyTokenOnGroupCreate = flag('11261', !!serverProps.privacyTokenOnGroupCreate)
	serverProps.privacyTokenOnGroupAdd = flag('11262', !!serverProps.privacyTokenOnGroupAdd)
	serverProps.privacyTokenOnLookup = flag('40287', !!serverProps.privacyTokenOnLookup)
	// a lifetime made up from missing values could delete tokens that still count
	if ('865' in values && '909' in values) serverProps.tcTokenLifetime = lifetime('865', '909')
	if ('996' in values && '997' in values) serverProps.tcTokenSentLifetime = lifetime('996', '997')

	const days = values['3639'] ? Number(values['3639']) : NaN
	if (Number.isFinite(days) && days >= 0) {
		serverProps.placeholderMessageResendMaxDays = days
	}
}

/** The settings saved in the credentials, or WA Web's defaults. The server doesn't send them again while they are unchanged. */
export const makeServerProps = (creds: AuthenticationCreds): ServerProps => {
	const serverProps: ServerProps = {
		/** AB prop 24941: send a cstoken to contacts without a valid tctoken. WA Web default: false. */
		nctTokenSendEnabled: false,
		/** AB prop 10518: gate tctoken on 1:1 messages. Default true (safe: avoids 463). */
		privacyTokenOn1to1: true,
		/** AB prop 9666: gate tctoken on profile picture IQs. WA Web default: true. */
		profilePicPrivacyToken: true,
		/** AB prop 14303: issue tctokens to LID instead of PN. WA Web default: false. */
		lidTrustedTokenIssueToLid: false,
		/** AB prop 3639: placeholder_message_resend_maximum_days_limit. WA Web default: 14 days. */
		placeholderMessageResendMaxDays: PLACEHOLDER_MAX_AGE_SECONDS / (24 * 60 * 60),
		/** AB prop 4746: gate username display and peer_recipient_username (WAWebUsernameGatingUtils). WA Web default: true. */
		usernameContactDisplay: true,
		/** AB prop 11261: send tctokens when creating a group. WA Web default: false. */
		privacyTokenOnGroupCreate: false,
		/** AB prop 11262: send tctokens when adding someone to a group. WA Web default: false. */
		privacyTokenOnGroupAdd: false,
		/** AB prop 40287: send tctokens when looking someone up. WA Web default: false. */
		privacyTokenOnLookup: false
	}
	const saved = currentServerProps(creds)
	if (saved) {
		applyServerProps(serverProps, saved.values)
	}

	return serverProps
}
