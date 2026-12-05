import { proto } from '../../../WAProto/index.js'
import { applyAppStatePage } from '../../Utils/app-state'
import { encodeSyncdPatch, newLTHashState } from '../../Utils/chat-utils'

const name = 'regular_low'
const keyId = Buffer.from('fixture-key').toString('base64')
const key = { keyData: Buffer.alloc(32, 7) }
const authentication = { snapshot: true, patch: true }
const fetchKeys = async () => ({ [keyId]: key })
const initial = newLTHashState()

const createPatch = async (state = initial, operation = proto.SyncdMutation.SyncdOperation.SET) => {
	const encoded = await encodeSyncdPatch(
		{
			type: name,
			index: ['setting_pushName'],
			syncAction: { pushNameSetting: { name: 'Test user' } },
			apiVersion: 1,
			operation
		},
		keyId,
		state,
		async () => key
	)
	return { ...encoded, patch: { ...encoded.patch, version: { version: encoded.state.version } } }
}

describe('Rust app-state processor', () => {
	it('commits a snapshot and a following remove with the legacy stored state shape', async () => {
		const set = await createPatch()
		const remove = await createPatch(set.state, proto.SyncdMutation.SyncdOperation.REMOVE)
		const records = set.patch.mutations?.flatMap(mutation => (mutation.record ? [mutation.record] : []))
		const snapshot = {
			version: set.patch.version,
			keyId: set.patch.keyId,
			mac: set.patch.snapshotMac,
			records
		}

		const restored = await applyAppStatePage(
			name,
			{ snapshot, patches: [] },
			initial,
			fetchKeys,
			{},
			undefined,
			authentication
		)

		expect(restored.state).toEqual(set.state)
		expect(Object.values(restored.mutations)[0]?.syncAction.value?.pushNameSetting?.name).toBe('Test user')

		const updated = await applyAppStatePage(
			name,
			{ patches: [remove.patch] },
			restored.state,
			fetchKeys,
			{},
			undefined,
			authentication
		)

		expect(updated.state).toEqual(remove.state)
		expect(updated.state.indexValueMap).toEqual({})
		expect(updated.state.hash).toEqual(initial.hash)
	})

	it('reports a missing key without advancing the collection', async () => {
		const { patch } = await createPatch()
		await expect(
			applyAppStatePage(name, { patches: [patch] }, initial, async () => ({}), {}, undefined, authentication)
		).rejects.toMatchObject({ data: { isMissingKey: true } })
		expect(initial).toEqual(newLTHashState())
	})

	it('rejects an unauthenticated patch before applying any changes', async () => {
		const { patch } = await createPatch()
		patch.patchMac = Buffer.alloc(32)
		await expect(
			applyAppStatePage(name, { patches: [patch] }, initial, fetchKeys, {}, undefined, authentication)
		).rejects.toThrow('patch MAC mismatch')
		expect(initial).toEqual(newLTHashState())
	})
})
