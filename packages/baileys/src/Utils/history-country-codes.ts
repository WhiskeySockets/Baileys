import type { proto } from 'protococktail'

export type LIDCountryCode = {
	/** WhatsApp account identifier as the phone supplied it. */
	lid: string
	/** WhatsApp country code as the phone supplied it. */
	countryCode: string
}

export const mergeLIDCountryCodes = (accounts: proto.IAccount[], codes?: Map<string, LIDCountryCode>) => {
	for (const { lid, countryCode } of accounts) {
		if (!lid?.trim() || !countryCode?.trim()) continue

		codes ??= new Map()
		// move each repeated LID to the position of its last valid code
		codes.delete(lid)
		codes.set(lid, { lid, countryCode })
	}

	return codes
}
