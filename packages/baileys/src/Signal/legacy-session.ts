/** Session metadata used to decide whether a persisted JS record can send. */
export type LegacySessionEntry = {
	registrationId?: number
	currentRatchet?: unknown
	indexInfo?: {
		baseKey?: string
		closed?: number
	}
}

export type LegacySessionRecord = {
	_sessions?: { [baseKey: string]: LegacySessionEntry | undefined }
	version?: string
	/** Bounded local retention for a backlog imported by the WASM engine. */
	skippedMessageKeyLimit?: number
	/**
	 * Pre-v1 records carry the id here instead of on each entry. libsignal's
	 * deserialize copies it down as a migration, so a record in that shape has
	 * live sessions that look unusable until the same thing is done here.
	 */
	registrationId?: number
}

/** libsignal marks a live session with `closed === -1`. */
const OPEN = -1

export const isLegacySessionRecord = (value: unknown): value is LegacySessionRecord =>
	typeof value === 'object' && value !== null && !ArrayBuffer.isView(value) && '_sessions' in value

export const legacySkippedKeyLimit = (record: LegacySessionRecord): number | undefined => {
	const limit = record.skippedMessageKeyLimit
	return limit !== undefined && Number.isInteger(limit) && limit >= 0 && limit <= 0xffff_ffff ? limit : undefined
}

/** The entry's own id, or the record's for a pre-v1 shape. */
export const entryRegistrationId = (
	entry: LegacySessionEntry | undefined,
	record: LegacySessionRecord
): number | undefined => (typeof entry?.registrationId === 'number' ? entry.registrationId : record.registrationId)

const isUsableEntry = (
	entry: LegacySessionEntry | undefined,
	record: LegacySessionRecord
): entry is LegacySessionEntry =>
	!!entry && typeof entryRegistrationId(entry, record) === 'number' && !!entry.currentRatchet

/**
 * The live session state, or undefined when every state is closed (or the
 * record is empty). Mirrors libsignal's `getOpenSession()`.
 */
export const pickOpenLegacySession = (record: LegacySessionRecord): LegacySessionEntry | undefined => {
	for (const entry of Object.values(record._sessions || {})) {
		if (isUsableEntry(entry, record) && entry.indexInfo?.closed === OPEN) {
			return entry
		}
	}

	return undefined
}

export const hasOpenLegacySession = (record: LegacySessionRecord): boolean => !!pickOpenLegacySession(record)
