import { Boom } from '@hapi/boom'
import { type AppStateBatch, processAppStatePatch, processAppStateSnapshot } from '@whiskeysockets/baileys-core'
import { proto } from 'protococktail'
import type { LTHashState, WAPatchName } from '../Types'
import { type ChatMutationMap, downloadExternalPatch, LTHashMismatchError } from './chat-utils'
import { toNumber } from './generics'
import { decodeSyncActionData } from './group-history-toggle'

type FetchKeys = (ids: string[]) => Promise<Record<string, proto.Message.IAppStateSyncKeyData>>

type AppStatePage = {
	snapshot?: proto.ISyncdSnapshot
	patches: proto.ISyncdPatch[]
}

const reconcileBatch = (batch: AppStateBatch, indexValueMap: LTHashState['indexValueMap']) => {
	for (const indexMac of batch.removedMacs()) {
		delete indexValueMap[Buffer.from(indexMac).toString('base64')]
	}

	const addedMacs: Map<string, Uint8Array> = batch.addedMacs()
	for (const [index, valueMac] of addedMacs) {
		indexValueMap[index] = { valueMac }
	}

	return { version: Number(batch.version), hash: Buffer.from(batch.hash), indexValueMap }
}

export const applyAppStatePage = async (
	name: WAPatchName,
	page: AppStatePage,
	initial: LTHashState,
	getKeys: FetchKeys,
	options: RequestInit,
	host: string | undefined,
	verification: { patch: boolean; snapshot: boolean },
	minimumVersion = initial.version
) => {
	const keyIds = new Set<string>()
	const addKey = (keyId: proto.IKeyId | null | undefined) => {
		if (keyId?.id?.length) keyIds.add(Buffer.from(keyId.id).toString('base64'))
	}

	if (page.snapshot) {
		if (verification.snapshot) addKey(page.snapshot.keyId)
		for (const record of page.snapshot.records ?? []) addKey(record.keyId)
	}

	const patches = await Promise.all(
		page.patches.map(async patch => {
			const mutations = patch.externalMutations
				? [
						...(patch.mutations ?? []),
						...(await downloadExternalPatch(patch.externalMutations, options, host)).mutations
					]
				: (patch.mutations ?? [])
			for (const mutation of mutations) addKey(mutation.record?.keyId)
			if (verification.patch) addKey(patch.keyId)
			return { ...patch, mutations }
		})
	)

	const ids = [...keyIds]
	const storedKeys = ids.length ? await getKeys(ids) : {}
	const keys = new Map<string, Uint8Array>()
	for (const id of ids) {
		const bytes = storedKeys[id]?.keyData
		if (bytes?.length) keys.set(id, bytes)
	}

	const mutations: ChatMutationMap = Object.create(null)
	let state = { ...initial, indexValueMap: { ...initial.indexValueMap } }
	const readBatch = (version: number, process: () => AppStateBatch, reset = false) => {
		try {
			const batch = process()
			try {
				const next = reconcileBatch(batch, reset ? {} : state.indexValueMap)
				if (next.version > minimumVersion) {
					for (const bytes of batch.actions()) {
						const syncAction = decodeSyncActionData(bytes)
						const index = Buffer.from(syncAction.index ?? []).toString()
						mutations[index] = { syncAction, index: JSON.parse(index) }
					}
				}

				state = next
			} finally {
				batch.free()
			}
		} catch (error) {
			if (error instanceof Error && error.name === 'AppStateKeyNotFound') {
				throw new Boom('app-state sync key is missing', { data: { isMissingKey: true } })
			}

			if (error instanceof Error && error.name === 'LTHashMismatchError') {
				throw new LTHashMismatchError(name, version)
			}

			throw error
		}
	}

	if (page.snapshot) {
		const snapshot = page.snapshot
		readBatch(
			toNumber(snapshot.version?.version),
			() => processAppStateSnapshot(name, proto.SyncdSnapshot.encode(snapshot).finish(), keys, verification.snapshot),
			true
		)
	}

	for (const patch of patches) {
		const previousMacs = new Map<string, Uint8Array>()
		for (const mutation of patch.mutations) {
			const index = mutation.record?.index?.blob
			if (!index) continue

			const id = Buffer.from(index).toString('base64')
			const value = state.indexValueMap[id]?.valueMac
			if (value) previousMacs.set(id, value)
		}

		readBatch(toNumber(patch.version?.version), () =>
			processAppStatePatch(
				name,
				proto.SyncdPatch.encode(patch).finish(),
				BigInt(state.version),
				state.hash,
				keys,
				previousMacs,
				verification.patch
			)
		)
	}

	return { state, mutations }
}
