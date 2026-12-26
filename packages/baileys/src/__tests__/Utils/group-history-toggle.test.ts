import { EventEmitter } from 'events'
import { proto } from 'protococktail'
import type { BaileysEventEmitter, Contact } from '../../Types'
import { applyAppStatePage } from '../../Utils/app-state'
import { chatModificationToAppPatch, encodeSyncdPatch, newLTHashState, processSyncAction } from '../../Utils/chat-utils'
import {
	decodeSyncActionData,
	encodeSyncActionData,
	type SyncActionValueWithGroupHistoryToggle
} from '../../Utils/group-history-toggle'

const GROUP = '120363000000000000@g.us'
const me: Contact = { id: '1@s.whatsapp.net' }
const keyId = Buffer.from('fixture-key').toString('base64')
const key = { keyData: Buffer.alloc(32, 7) }

describe('group_history_toggle app state', () => {
	it('builds the WA Web mutation: regular_low, index [group_history_toggle, jid], version 1', () => {
		const patch = chatModificationToAppPatch({ groupHistoryToggle: true }, GROUP)
		expect(patch).toMatchObject({ index: ['group_history_toggle', GROUP], type: 'regular_low', apiVersion: 1 })
		expect((patch.syncAction as SyncActionValueWithGroupHistoryToggle).groupHistoryToggleAction).toEqual({
			groupHistoryToggleMode: 1
		})
	})

	it('writes the toggle as SyncActionValue field 97 and reads it back', () => {
		const bytes = encodeSyncActionData({
			index: Buffer.from(JSON.stringify(['group_history_toggle', GROUP])),
			value: {
				timestamp: 123,
				groupHistoryToggleAction: { groupHistoryToggleMode: 2 }
			} as SyncActionValueWithGroupHistoryToggle,
			padding: new Uint8Array(0),
			version: 1
		})
		// protobufjs keeps the known fields
		const plain = proto.SyncActionData.decode(bytes)
		expect(Number(plain.value?.timestamp)).toBe(123)
		expect(plain.version).toBe(1)
		// SyncActionValue field 97 (length-delimited key 0x8a 0x06) holding mode 2
		expect(Buffer.from(bytes).includes(Buffer.from([0x8a, 0x06, 0x02, 0x08, 0x02]))).toBe(true)
		const decoded = decodeSyncActionData(bytes)
		expect((decoded.value as SyncActionValueWithGroupHistoryToggle).groupHistoryToggleAction).toEqual({
			groupHistoryToggleMode: 2
		})
	})

	it.each([
		[true, 1],
		[false, 2]
	])('survives an encrypted patch and is emitted as chats.update (toggle %s)', async (toggle, mode) => {
		const patchCreate = chatModificationToAppPatch({ groupHistoryToggle: toggle }, GROUP)
		expect((patchCreate.syncAction as SyncActionValueWithGroupHistoryToggle).groupHistoryToggleAction).toEqual({
			groupHistoryToggleMode: mode
		})
		const encoded = await encodeSyncdPatch(patchCreate, keyId, newLTHashState(), async () => key)
		const records = encoded.patch.mutations!.flatMap(m => (m.record ? [m.record] : []))
		const { mutations } = await applyAppStatePage(
			'regular_low',
			{
				snapshot: {
					version: { version: encoded.state.version },
					keyId: encoded.patch.keyId,
					mac: encoded.patch.snapshotMac,
					records
				},
				patches: []
			},
			newLTHashState(),
			async () => ({ [keyId]: key }),
			{},
			undefined,
			{ snapshot: true, patch: true }
		)
		const mutation = Object.values(mutations)[0]!
		expect(mutation.index).toEqual(['group_history_toggle', GROUP])

		const ev = new EventEmitter() as unknown as BaileysEventEmitter
		const updates: unknown[] = []
		ev.on('chats.update', u => updates.push(...u))
		processSyncAction(mutation, ev, me)
		expect(updates).toEqual([{ id: GROUP, groupHistoryToggle: toggle }])
	})

	it('decodes bytes to a plain Uint8Array, whose JSON form differs from that of a Buffer', () => {
		const bytes = Uint8Array.from(
			encodeSyncActionData({ index: Buffer.from('["contact"]'), value: { timestamp: 1 }, version: 1 })
		)
		const { index } = decodeSyncActionData(bytes)
		expect(Buffer.isBuffer(index)).toBe(false)
		expect(JSON.stringify(index)).toBe(JSON.stringify(Uint8Array.from(Buffer.from('["contact"]'))))
	})

	it('keeps a negative version', () => {
		const bytes = encodeSyncActionData({
			value: { groupHistoryToggleAction: { groupHistoryToggleMode: 1 } } as SyncActionValueWithGroupHistoryToggle,
			version: -1
		})
		expect(proto.SyncActionData.decode(bytes).version).toBe(-1)
	})

	it('keeps the toggle when a mutation is rebuilt through the wire format (own events)', () => {
		const value: SyncActionValueWithGroupHistoryToggle = { groupHistoryToggleAction: { groupHistoryToggleMode: 2 } }
		const syncAction = decodeSyncActionData(
			encodeSyncActionData({
				index: Buffer.from(JSON.stringify(['group_history_toggle', GROUP])),
				value,
				version: 1
			})
		)
		const ev = new EventEmitter() as unknown as BaileysEventEmitter
		const updates: unknown[] = []
		ev.on('chats.update', u => updates.push(...u))
		processSyncAction({ syncAction, index: ['group_history_toggle', GROUP] }, ev, me)
		expect(updates).toEqual([{ id: GROUP, groupHistoryToggle: false }])
	})

	it('waits for the chat during the initial sync', () => {
		const ev = new EventEmitter() as unknown as BaileysEventEmitter
		const updates: { conditional?: unknown }[] = []
		ev.on('chats.update', u => updates.push(...u))
		processSyncAction(
			{
				syncAction: {
					value: { groupHistoryToggleAction: { groupHistoryToggleMode: 1 } } as SyncActionValueWithGroupHistoryToggle
				},
				index: ['group_history_toggle', GROUP]
			},
			ev,
			me,
			{ accountSettings: { unarchiveChats: false } }
		)
		expect(updates).toHaveLength(1)
		expect(typeof updates[0]!.conditional).toBe('function')
	})

	it('ignores a toggle without an ON or OFF mode', () => {
		const ev = new EventEmitter() as unknown as BaileysEventEmitter
		const updates: unknown[] = []
		ev.on('chats.update', u => updates.push(...u))
		processSyncAction({ syncAction: { value: {} }, index: ['group_history_toggle', GROUP] }, ev, me)
		expect(updates).toEqual([])
	})
})
