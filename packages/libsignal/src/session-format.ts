/**
 * The session row formats this package reads and writes, for hosts that need
 * to inspect or convert stored rows outside an operation (for example to move
 * a session to a new address).
 */
import type { LegacySnapshotSession } from '@whiskeysockets/baileys-core'
import { SessionRecord } from '@whiskeysockets/baileys-core'
import { hasOpenLegacySession, isLegacySessionRecord, type LegacySessionRecord } from './legacy-session.js'
import { fromTypedRecord } from './legacy-session-codec.js'
import type { StoredSession } from './store.js'

export {
	entryRegistrationId,
	hasOpenLegacySession,
	isLegacySessionRecord,
	legacySkippedKeyLimit,
	pickOpenLegacySession,
	type LegacySessionEntry,
	type LegacySessionRecord
} from './legacy-session.js'
export { fromTypedRecord, toTypedRecord } from './legacy-session-codec.js'

/** A core legacy projection as the JSON row 6.x reads, keeping the backlog limit. */
export const toStoredSession = ({ record, skippedKeyLimit }: LegacySnapshotSession): LegacySessionRecord => {
	const stored = fromTypedRecord(record)
	if (skippedKeyLimit !== undefined) stored.skippedMessageKeyLimit = skippedKeyLimit
	return stored
}

/** Does a stored row, in either format, hold a session that can send? */
export const hasOpenSession = (stored: StoredSession | null | undefined): boolean => {
	if (!stored) return false
	if (isLegacySessionRecord(stored)) return hasOpenLegacySession(stored)

	try {
		const record = SessionRecord.deserialize(stored)
		try {
			return record.haveOpenSession()
		} finally {
			record.free()
		}
	} catch {
		return false
	}
}
