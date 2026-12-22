import type { WABrowserDescription } from '../Types'

export enum CompanionWebClientType {
	UNKNOWN = 0,
	CHROME = 1,
	EDGE = 2,
	FIREFOX = 3,
	IE = 4,
	OPERA = 5,
	SAFARI = 6,
	ELECTRON = 7,
	UWP = 8,
	OTHER_WEB_CLIENT = 9
}

const BROWSER_TO_COMPANION_WEB_CLIENT: Record<string, CompanionWebClientType> = {
	Chrome: CompanionWebClientType.CHROME,
	Edge: CompanionWebClientType.EDGE,
	Firefox: CompanionWebClientType.FIREFOX,
	IE: CompanionWebClientType.IE,
	Opera: CompanionWebClientType.OPERA,
	Safari: CompanionWebClientType.SAFARI
}

export const getCompanionWebClientType = ([os, browserName]: WABrowserDescription): CompanionWebClientType => {
	if (browserName === 'Desktop') {
		return os === 'Windows' ? CompanionWebClientType.UWP : CompanionWebClientType.ELECTRON
	}

	return BROWSER_TO_COMPANION_WEB_CLIENT[browserName] || CompanionWebClientType.OTHER_WEB_CLIENT
}

export const getCompanionPlatformId = (browser: WABrowserDescription): string => {
	return getCompanionWebClientType(browser).toString()
}

/** OS names WhatsApp is known to accept in `companion_platform_display`. */
const PAIRING_CODE_OS = ['Mac OS', 'Windows', 'Ubuntu']

/**
 * The platform fields of a pairing code request. WhatsApp answers it with bad-request when the display
 * has a custom app name, so those fall back to `Chrome` and `Mac OS`. The linked device keeps the
 * configured name, which is sent separately in the registration.
 */
export const getPairingCodePlatform = (browser: WABrowserDescription): { id: string; display: string } => {
	const [os, browserName] = browser
	// [name, 'Android', ''] is the Android companion, not a web browser
	if (browserName.toLowerCase().includes('android')) {
		return { id: getCompanionPlatformId(browser), display: `${browserName} (${os})` }
	}

	const name =
		browserName === 'Desktop' || Object.keys(BROWSER_TO_COMPANION_WEB_CLIENT).includes(browserName)
			? browserName
			: 'Chrome'
	const knownOs = PAIRING_CODE_OS.includes(os) ? os : 'Mac OS'
	return { id: getCompanionPlatformId([knownOs, name, browser[2]]), display: `${name} (${knownOs})` }
}

export const buildPairingQRData = (
	ref: string,
	noiseKeyB64: string,
	identityKeyB64: string,
	advB64: string,
	browser: WABrowserDescription
): string => {
	return (
		'https://wa.me/settings/linked_devices#' +
		[ref, noiseKeyB64, identityKeyB64, advB64, getCompanionPlatformId(browser)].join(',')
	)
}
