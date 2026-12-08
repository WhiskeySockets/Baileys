import { proto } from 'protococktail'
import { bytesField, readFields, varintField } from './proto-wire'

/** app state index name, `WAWebSyncdConst.Actions.GroupHistoryToggle` */
export const GROUP_HISTORY_TOGGLE_ACTION = 'group_history_toggle'

/** `SyncActionValue.groupHistoryToggleAction` field number; newer than protococktail */
const GROUP_HISTORY_TOGGLE_FIELD = 97

/** `SyncActionValue.GroupHistoryToggleAction.GroupHistoryToggleMode` */
export const GroupHistoryToggleMode = {
	UNKNOWN: 0,
	ON: 1,
	OFF: 2
} as const

export type GroupHistoryToggleAction = { groupHistoryToggleMode?: number }

/** a SyncActionValue that may carry the hand-coded `groupHistoryToggleAction` (field 97) */
export type SyncActionValueWithGroupHistoryToggle = proto.ISyncActionValue & {
	groupHistoryToggleAction?: GroupHistoryToggleAction
}

/** reads SyncActionValue field 97 out of encoded SyncActionData, which protobufjs drops */
export const readGroupHistoryToggleAction = (syncActionData: Uint8Array): GroupHistoryToggleAction | undefined => {
	for (const { field, value } of readFields(syncActionData)) {
		if (field !== 2 || !(value instanceof Uint8Array)) continue
		for (const inner of readFields(value)) {
			if (inner.field !== GROUP_HISTORY_TOGGLE_FIELD || !(inner.value instanceof Uint8Array)) continue
			const action: GroupHistoryToggleAction = {}
			for (const mode of readFields(inner.value)) {
				if (mode.field === 1 && typeof mode.value === 'number') {
					action.groupHistoryToggleMode = mode.value
				}
			}

			return action
		}
	}

	return undefined
}

/** decodes SyncActionData and keeps a `groupHistoryToggleAction` on its value */
export const decodeSyncActionData = (bytes: Uint8Array): proto.ISyncActionData => {
	const syncAction = proto.SyncActionData.decode(bytes)
	const toggle = readGroupHistoryToggleAction(bytes)
	if (toggle) {
		const value = (syncAction.value || proto.SyncActionValue.create()) as SyncActionValueWithGroupHistoryToggle
		value.groupHistoryToggleAction = toggle
		syncAction.value = value
	}

	return syncAction
}

/** encodes SyncActionData, writing a `groupHistoryToggleAction` on the value as field 97 */
export const encodeSyncActionData = (data: proto.ISyncActionData): Uint8Array => {
	const value: SyncActionValueWithGroupHistoryToggle | null | undefined = data.value
	const toggle = value?.groupHistoryToggleAction
	if (!toggle) {
		return proto.SyncActionData.encode(data).finish()
	}

	const valueBytes = Buffer.concat([
		proto.SyncActionValue.encode(value).finish(),
		bytesField(
			GROUP_HISTORY_TOGGLE_FIELD,
			varintField(1, toggle.groupHistoryToggleMode ?? GroupHistoryToggleMode.UNKNOWN)
		)
	])
	return Buffer.concat([
		data.index ? bytesField(1, data.index) : Buffer.alloc(0),
		bytesField(2, valueBytes),
		data.padding ? bytesField(3, data.padding) : Buffer.alloc(0),
		// int32: protobufjs writes a negative version as a 10 byte varint, varintField would clamp it
		typeof data.version === 'number' ? proto.SyncActionData.encode({ version: data.version }).finish() : Buffer.alloc(0)
	])
}
