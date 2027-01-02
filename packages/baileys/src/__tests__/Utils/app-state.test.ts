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

	describe('with a snapshot', () => {
		const jids = ['15555550101@s.whatsapp.net', '15555550102@s.whatsapp.net', '15555550103@s.whatsapp.net']
		const makePage = async () => {
			let state = newLTHashState()
			let last: Awaited<ReturnType<typeof createPatch>> | undefined
			const records: proto.ISyncdRecord[] = []
			for (const jid of jids) {
				last = await createPatch(
					state,
					'critical_unblock_low',
					['contact', jid],
					{ contactAction: { fullName: jid } },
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
			return { page, records, version }
		}

		const apply = (
			page: Parameters<typeof applyAppStatePage>[1],
			{ verify = true, getKeys = fetchKeys as Parameters<typeof applyAppStatePage>[3], release = false } = {}
		) =>
			applyAppStatePage(
				'critical_unblock_low',
				page,
				newLTHashState(),
				getKeys,
				{},
				undefined,
				{ snapshot: verify, patch: verify },
				undefined,
				release
			)

		it.each([false, true])('reads the same page again after a missing key (verify=%s)', async verify => {
			const { page, records } = await makePage()
			await expect(apply(page, { verify, getKeys: async () => ({}) })).rejects.toMatchObject({
				data: { isMissingKey: true, missingKeyIds: [keyId] }
			})
			expect(page.snapshot!.records).toBe(records)

			const applied = await apply(page, { verify })
			expect(Object.values(applied.mutations).map(mutation => mutation.index[1])).toEqual(jids)
			expect(Object.keys(applied.state.indexValueMap)).toHaveLength(jids.length)
		})

		it('leaves the page as it is by default', async () => {
			const { page, records } = await makePage()
			const { snapshot } = page
			const before = structuredClone(page)
			// without the last parameter, like callers that don't know it
			await applyAppStatePage('critical_unblock_low', page, newLTHashState(), fetchKeys, {}, undefined, authentication)
			expect(page.snapshot).toBe(snapshot)
			expect(page.snapshot!.records).toBe(records)
			expect(structuredClone(page)).toEqual(before)
		})

		it('takes a frozen page', async () => {
			const { page } = await makePage()
			Object.freeze(page.snapshot)
			const applied = await apply(Object.freeze(page))
			expect(Object.keys(applied.mutations)).toHaveLength(jids.length)
		})

		it('lets go of the records only when asked to', async () => {
			const { page, version } = await makePage()
			const kept = await apply(page)
			expect(page.snapshot!.records).toHaveLength(jids.length)

			const released = await apply(page, { release: true })
			expect(page.snapshot).toEqual({ version })
			expect(released).toEqual(kept)
		})

		it('gives each MAC memory of its own', async () => {
			const { page, records } = await makePage()
			const { state } = await apply(page)
			const macs = Object.values(state.indexValueMap).map(({ valueMac }) => valueMac)
			const expected = records.map(record => Buffer.from(record.value!.blob!).subarray(-32))
			// a store can write the buffer of a MAC, and a transfer must not take the others along
			expect(macs.map(value => Buffer.from(value.buffer))).toEqual(expected)
			structuredClone(macs[0], { transfer: [macs[0]!.buffer as ArrayBuffer] })
			expect(macs.slice(1).map(value => Buffer.from(value))).toEqual(expected.slice(1))
		})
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
