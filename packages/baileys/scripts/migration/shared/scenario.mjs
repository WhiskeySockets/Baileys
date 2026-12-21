// Synthetic identities used by every fixture. The phone numbers sit in the
// 555-01XX block reserved for fiction; the LIDs and group id are made up.
export const PARTIES = {
	alice: { pnUser: '15555550101', lidUser: '100000000000101', device: 7 },
	bob: { pnUser: '15555550102', lidUser: '100000000000102', device: 9 }
}

export const GROUP_JID = '120363000000000101@g.us'

export const APP_STATE_NAME = 'regular_high'

/** Key ids are base64 with both `+` and `/` so the multi-file name mangling is exercised. */
export const APP_STATE_KEY_ID_BYTES = {
	alice: [0xfb, 0xef, 0xff, 0x00, 0x00, 0x01],
	bob: [0xfb, 0xef, 0xff, 0x00, 0x00, 0x02]
}

export const pnJid = (party, withDevice = true) =>
	withDevice ? `${party.pnUser}:${party.device}@s.whatsapp.net` : `${party.pnUser}@s.whatsapp.net`

export const lidJid = (party, withDevice = true) =>
	withDevice ? `${party.lidUser}:${party.device}@lid` : `${party.lidUser}@lid`

/**
 * The jid each side uses to address the other. 6.x has no LID support, so it
 * addresses by phone number; 7.x addresses by LID like WhatsApp does today.
 */
export const addressJid = (party, addressing) => (addressing === 'lid' ? lidJid(party) : pnJid(party))

/** The record every fixture puts in creds to check unknown fields survive. */
export const CREDS_PROBE_FIELD = 'migrationProbe'
export const makeCredsProbe = () => ({
	note: 'synthetic field unknown to Baileys',
	nested: { list: ['a', 'b', 'c'], flag: true, count: 3 },
	bytes: Buffer.from('migration-probe-bytes', 'utf-8')
})
