import { proto } from 'protococktail'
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

	it('gives each action of a mixed patch its own operation', async () => {
		const { SET, REMOVE } = proto.SyncdMutation.SyncdOperation
		const change = async (chat: string, operation: proto.SyncdMutation.SyncdOperation) => {
			const { patch } = await encodeSyncdPatch(
				{
					type: name,
					index: ['mute', chat],
					syncAction: { muteAction: { muted: operation === SET } },
					apiVersion: 2,
					operation
				},
				keyId,
				initial,
				async () => key
			)
			return patch.mutations![0]!
		}

		const mutations = [
			await change('a', REMOVE),
			await change('b', SET),
			// a mutation without a record has no action, so positions in the patch and in the result differ
			{ operation: REMOVE },
			await change('c', SET),
			await change('d', REMOVE)
		]
		const { mutations: applied } = await applyAppStatePage(
			name,
			{ patches: [{ version: { version: 1 }, keyId: { id: Buffer.from(keyId, 'base64') }, mutations }] },
			initial,
			fetchKeys,
			{},
			undefined,
			{ snapshot: false, patch: false }
		)
		expect(Object.values(applied).map(({ index, operation }) => [index[1], operation])).toEqual([
			['a', REMOVE],
			['b', SET],
			['c', SET],
			['d', REMOVE]
		])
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
