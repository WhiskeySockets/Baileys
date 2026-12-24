import { proto } from 'protococktail'
import { applyAppStatePage } from '../../Utils/app-state'
import { encodeSyncdPatch, newLTHashState, processSyncAction } from '../../Utils/chat-utils'

const keyId = Buffer.from('fixture-key').toString('base64')
const key = { keyData: Buffer.alloc(32, 7) }
const authentication = { snapshot: true, patch: true }
const fetchKeys = async () => ({ [keyId]: key })
const me = { id: '15555550100@s.whatsapp.net' }

const createPatch = async (
	state: ReturnType<typeof newLTHashState>,
	name: 'critical_unblock_low' | 'regular_low',
	index: string[],
	syncAction: proto.ISyncActionValue,
	operation: proto.SyncdMutation.SyncdOperation
) => {
	const encoded = await encodeSyncdPatch(
		{ type: name, index, syncAction, apiVersion: 2, operation },
		keyId,
		state,
		async () => key
	)
	return { ...encoded, patch: { ...encoded.patch, version: { version: encoded.state.version } } }
}

describe('applyAppStatePage mutation operation', () => {
	it('carries REMOVE through and does not upsert a removed contact', async () => {
		const jid = '15555550101@s.whatsapp.net'
		const set = await createPatch(
			newLTHashState(),
			'critical_unblock_low',
			['contact', jid],
			{ contactAction: { fullName: 'Fixture User' } },
			proto.SyncdMutation.SyncdOperation.SET
		)
		// The same empty contact action removeContact sends.
		const remove = await createPatch(
			set.state,
			'critical_unblock_low',
			['contact', jid],
			{ contactAction: {} },
			proto.SyncdMutation.SyncdOperation.REMOVE
		)

		const applied = await applyAppStatePage(
			'critical_unblock_low',
			{ patches: [remove.patch] },
			set.state,
			fetchKeys,
			{},
			undefined,
			authentication
		)

		const mutation = Object.values(applied.mutations)[0]
		expect(mutation?.operation).toBe(proto.SyncdMutation.SyncdOperation.REMOVE)

		const emitted: [string, unknown][] = []
		const ev = { emit: (event: string, data: unknown) => emitted.push([event, data]) }
		processSyncAction(mutation!, ev as never, me)

		expect(emitted).toEqual([['contacts.update', [{ id: jid, name: undefined, notify: undefined }]]])
	})

	it('does not reapply an archive REMOVE tombstone', async () => {
		const jid = '15555550101@s.whatsapp.net'
		const set = await createPatch(
			newLTHashState(),
			'regular_low',
			['archive', jid],
			{ archiveChatAction: { archived: true } },
			proto.SyncdMutation.SyncdOperation.SET
		)
		const remove = await createPatch(
			set.state,
			'regular_low',
			['archive', jid],
			{},
			proto.SyncdMutation.SyncdOperation.REMOVE
		)

		const applied = await applyAppStatePage(
			'regular_low',
			{ patches: [remove.patch] },
			set.state,
			fetchKeys,
			{},
			undefined,
			authentication
		)

		const mutation = Object.values(applied.mutations)[0]
		expect(mutation?.operation).toBe(proto.SyncdMutation.SyncdOperation.REMOVE)

		const emitted: [string, unknown][] = []
		const ev = { emit: (event: string, data: unknown) => emitted.push([event, data]) }
		processSyncAction(mutation!, ev as never, me)

		expect(emitted).toEqual([])
	})

	it('reports snapshot actions as SET', async () => {
		const jid = '15555550101@s.whatsapp.net'
		const set = await createPatch(
			newLTHashState(),
			'critical_unblock_low',
			['contact', jid],
			{ contactAction: { fullName: 'Fixture User' } },
			proto.SyncdMutation.SyncdOperation.SET
		)
		const records = set.patch.mutations?.flatMap(mutation => (mutation.record ? [mutation.record] : []))
		const snapshot = {
			version: set.patch.version,
			keyId: set.patch.keyId,
			mac: set.patch.snapshotMac,
			records
		}

		const applied = await applyAppStatePage(
			'critical_unblock_low',
			{ snapshot, patches: [] },
			newLTHashState(),
			fetchKeys,
			{},
			undefined,
			authentication
		)

		const mutation = Object.values(applied.mutations)[0]
		expect(mutation?.operation).toBe(proto.SyncdMutation.SyncdOperation.SET)
	})

	it('keeps the MACs of a snapshot in one piece of memory, and drops its records', async () => {
		const jids = ['15555550101@s.whatsapp.net', '15555550102@s.whatsapp.net', '15555550103@s.whatsapp.net']
		let state = newLTHashState()
		let last: Awaited<ReturnType<typeof createPatch>> | undefined
		const records: proto.ISyncdRecord[] = []
		for (const jid of jids) {
			const syncAction = { contactAction: { fullName: jid } }
			last = await createPatch(
				state,
				'critical_unblock_low',
				['contact', jid],
				syncAction,
				proto.SyncdMutation.SyncdOperation.SET
			)
			state = last.state
			records.push(last.patch.mutations![0]!.record!)
		}

		const { version, keyId: id, snapshotMac: mac } = last!.patch
		const page: Parameters<typeof applyAppStatePage>[1] = {
			snapshot: { version, keyId: id, mac, records },
			patches: []
		}
		const applied = await applyAppStatePage(
			'critical_unblock_low',
			page,
			newLTHashState(),
			fetchKeys,
			{},
			undefined,
			authentication
		)

		expect(page.snapshot).toEqual({ version })
		expect(Object.values(applied.mutations).map(mutation => mutation.index[1])).toEqual(jids)
		const macs = Object.values(applied.state.indexValueMap).map(({ valueMac }) => valueMac)
		expect(macs.map(value => Buffer.from(value))).toEqual(
			records.map(record => Buffer.from(record.value!.blob!).subarray(-32))
		)
		expect(new Set(macs.map(value => value.buffer)).size).toBe(1)
	})

	it.each([false, true])(
		'throws isMissingKey with missingKeyIds when a REMOVE mutation key is missing (verify=%s)',
		async verify => {
			const jid = '15555550101@s.whatsapp.net'
			const set = await createPatch(
				newLTHashState(),
				'critical_unblock_low',
				['contact', jid],
				{ contactAction: { fullName: 'Fixture User' } },
				proto.SyncdMutation.SyncdOperation.SET
			)
			const removeKeyId = Buffer.from('missing-remove-key').toString('base64')
			const removeKey = { keyData: Buffer.alloc(32, 9) }
			const remove = await encodeSyncdPatch(
				{
					type: 'critical_unblock_low',
					index: ['contact', jid],
					syncAction: { contactAction: {} },
					apiVersion: 2,
					operation: proto.SyncdMutation.SyncdOperation.REMOVE
				},
				removeKeyId,
				set.state,
				async () => removeKey
			)
			const removePatch = { ...remove.patch, version: { version: remove.state.version } }

			await expect(
				applyAppStatePage('critical_unblock_low', { patches: [removePatch] }, set.state, fetchKeys, {}, undefined, {
					snapshot: verify,
					patch: verify
				})
			).rejects.toMatchObject({
				data: {
					isMissingKey: true,
					missingKeyIds: [removeKeyId]
				}
			})
		}
	)
})
