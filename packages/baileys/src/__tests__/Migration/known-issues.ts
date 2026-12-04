import type { FixtureManifest, StoreKind } from './fixtures'

export type KnownIssueContext = {
	manifest: FixtureManifest
	store: StoreKind
	repository: string
}

export type KnownIssue = {
	/** Short slug shown in the test name. */
	id: string
	/** The matrix checks it breaks, as named in migration-matrix.test.ts. */
	checks: string[]
	applies: (ctx: KnownIssueContext) => boolean
	description: string
}

/**
 * Open migration bugs in the current build. Each entry turns the matching
 * matrix cases into `it.failing`: the run stays green while the bug is open and
 * fails as soon as it is fixed, so the entry is removed together with the fix.
 *
 * Never add an entry to make a new regression pass. A newly failing matrix
 * case blocks the release; only bugs that already shipped belong here.
 */
export const KNOWN_ISSUES: KnownIssue[] = [
	{
		id: 'multi-file-sender-key-prefix',
		checks: ['list:sender-key'],
		applies: () => true,
		description:
			"useMultiFileAuthState's list/listIds('sender-key') select files by the `sender-key-` prefix, which also " +
			'matches every `sender-key-memory-*.json`. migrateAuthState then copies each sender-key-memory record a ' +
			'second time as a bogus `sender-key` row with id `memory-<group>`, and its verify pass still reports success ' +
			'because both sides are enumerated the same way.'
	},
	{
		id: 'legacy-sender-key-record-format',
		checks: ['pending:group-alice-pending', 'pending:group-bob-pending', 'group-continuity'],
		// 6.17.16 stores a sender key as the plain array of state structures (no Buffer wrapper).
		applies: ({ manifest }) => manifest.version === '6.17.16',
		description:
			'SenderKeyRecord.deserialize only accepts the Buffer-wrapped JSON that 6.7.24 and 7.x write. The fallback for the ' +
			'older plain-array record was dropped in 7.0.0-rc.4 (#1820), so a 6.17.16 user can neither decrypt group ' +
			'messages from known senders nor send to groups: loadSenderKey throws `SyntaxError: ... is not valid JSON`.'
	},
	{
		id: 'sender-message-key-array-buffer',
		checks: ['pending:group-alice-skipped'],
		applies: () => true,
		description:
			'Sender key records are stored with plain JSON.stringify, so a skipped message key seed is written as ' +
			"{ type: 'Buffer', data: [..numbers] }. Since 7.0.0-rc.4 BufferJSON.reviver only revives the base64 form, " +
			'so decrypting a group message that arrives after a newer one fails with `Expected Buffer instead of: ' +
			'Object` (SenderMessageKey -> deriveSecrets). 6.7.24 and 7.0.0-rc.1..3 could decrypt it.'
	},
	{
		id: 'pn-session-migration-needs-device-list',
		checks: ['pn-to-lid'],
		applies: ({ manifest }) => manifest.addressing === 'pn',
		description:
			'migrateSession(pn, lid) only moves sessions for devices listed in the `device-list` record, which 6.x ' +
			'never wrote. When a 6.x user learns a contact LID, the phone-number session is left behind and the next ' +
			'message, decrypted on the LID address, fails with `SessionError: No session record`.'
	}
]
