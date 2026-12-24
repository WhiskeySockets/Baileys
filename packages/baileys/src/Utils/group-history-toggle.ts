import { proto } from 'protococktail'

/** app state index name, `WAWebSyncdConst.Actions.GroupHistoryToggle` */
export const GROUP_HISTORY_TOGGLE_ACTION = 'group_history_toggle'

/** `SyncActionValue.GroupHistoryToggleAction.GroupHistoryToggleMode` */
export const GroupHistoryToggleMode = {
	UNKNOWN: 0,
	ON: 1,
	OFF: 2
} as const

export type GroupHistoryToggleAction = proto.SyncActionValue.IGroupHistoryToggleAction

/** protococktail has `SyncActionValue.groupHistoryToggleAction` (field 97) since 2.1057788672.0 */
export type SyncActionValueWithGroupHistoryToggle = proto.ISyncActionValue

export const decodeSyncActionData = (bytes: Uint8Array): proto.ISyncActionData =>
	// protobufjs reads the text in a `Buffer` natively, and in other arrays piece by piece
	proto.SyncActionData.decode(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength))

export const encodeSyncActionData = (data: proto.ISyncActionData): Uint8Array =>
	proto.SyncActionData.encode(data).finish()
