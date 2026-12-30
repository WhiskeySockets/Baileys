import type { SignalDataTypeMap } from '../Types'

/** Every type of record that a key store can have. */
export const KEY_TYPES = [
	'pre-key',
	'session',
	'sender-key',
	'sender-key-memory',
	'app-state-sync-key',
	'app-state-sync-version',
	'lid-mapping',
	'device-list',
	'tctoken',
	'identity-key',
	'message-secret'
] as const satisfies ReadonlyArray<keyof SignalDataTypeMap>

/** Fails to compile when a key type Baileys stores is missing above */
type MissingTypes = Exclude<keyof SignalDataTypeMap, (typeof KEY_TYPES)[number]>
const allTypesCovered: [MissingTypes] extends [never] ? true : MissingTypes = true
void allTypesCovered
