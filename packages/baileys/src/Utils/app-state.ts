import { Boom } from '@hapi/boom'
import { type AppStateBatch, generateContentMac, processAppStatePatch, processAppStateSnapshot } from 'baileys-core'
import { proto } from 'protococktail'
import { type ChatMutation, DisconnectReason, type LTHashState, type SignalKeyStore, type WAPatchName } from '../Types'
import { expandAppStateValueMacKey } from './app-state-native'
import { type ChatMutationMap, downloadExternalPatch, LTHashMismatchError } from './chat-utils'
import { toNumber } from './generics'
import { decodeSyncActionData } from './group-history-toggle'
import { nextTurn } from './map-yielding'

type FetchKeys = (ids: string[]) => Promise<Record<string, proto.Message.IAppStateSyncKeyData>>

type AppStatePage = {
	snapshot?: proto.ISyncdSnapshot
	patches: proto.ISyncdPatch[]
}

/**
 * How many versions of one app-state sync key id are kept.
 *
 * A key id is only the sharing device id and an epoch, and WhatsApp can share
 * two different keys under the same id. Records encrypted with either key can
 * stay live in a collection, so overwriting the older key makes those records
 * undecryptable and the whole snapshot fails with "decryption failed".
 * The key received last stays under the plain id; the key it replaced is kept
 * under `${id}.1`, `${id}.2`, ...
 */
export const MAX_APP_STATE_SYNC_KEY_VERSIONS = 4

export const getAppStateSyncKeyVersionIds = (keyId: string) => {
	const ids = [keyId]
	for (let i = 1; i < MAX_APP_STATE_SYNC_KEY_VERSIONS; i++) ids.push(`${keyId}.${i}`)
	return ids
}

const sameBytes = (a: Uint8Array | null | undefined, b: Uint8Array | null | undefined) =>
	!!a?.length && !!b?.length && Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0

export type AppStateSyncKeyEntry = {
	keyId: string
	keyData: proto.Message.IAppStateSyncKeyData
}

/**
 * Stores shared app-state sync keys without losing different keys stored
 * earlier under the same id. Reads existing plain keys in one batch (and only
 * reads `.1`..`.3` history slots for ids whose key data changed), then writes
 * all updates in one `set` call. Returns the key ids (in arrival order) that
 * replaced a different key.
 */
export const storeAppStateSyncKeys = async (
	keyStore: SignalKeyStore,
	entries: readonly AppStateSyncKeyEntry[]
): Promise<string[]> => {
	if (!entries.length) return []

	const uniqueIds = [...new Set(entries.map(({ keyId }) => keyId))]
	const state: Record<string, proto.Message.IAppStateSyncKeyData | null | undefined> = {
		...(await keyStore.get('app-state-sync-key', uniqueIds))
	}

	// Only ids that will replace an earlier non-empty key need their `.1`..`.3` slots loaded.
	const needsHistory = new Set<string>()
	const seenBytes = new Map<string, Uint8Array>()
	for (const { keyId, keyData } of entries) {
		const stored = state[keyId]
		if (stored?.keyData?.length && !sameBytes(stored.keyData, keyData.keyData)) {
			needsHistory.add(keyId)
			continue
		}

		const prev = seenBytes.get(keyId)
		if (prev && !sameBytes(prev, keyData.keyData)) {
			needsHistory.add(keyId)
		} else if (keyData.keyData?.length) {
			seenBytes.set(keyId, keyData.keyData)
		}
	}

	if (needsHistory.size) {
		const versionIds = [...needsHistory].flatMap(id => getAppStateSyncKeyVersionIds(id).slice(1))
		Object.assign(state, await keyStore.get('app-state-sync-key', versionIds))
	}

	const write: Record<string, proto.Message.IAppStateSyncKeyData | null> = {}
	const replaced: string[] = []
	for (const { keyId, keyData } of entries) {
		const ids = getAppStateSyncKeyVersionIds(keyId)
		const current = state[keyId]
		const keep = !!current?.keyData?.length && !sameBytes(current.keyData, keyData.keyData)
		state[keyId] = write[keyId] = keyData
		if (keep) {
			replaced.push(keyId)
			const earlier = [current]
			for (const id of ids.slice(1)) {
				const data = state[id]
				if (
					data?.keyData?.length &&
					!sameBytes(data.keyData, keyData.keyData) &&
					!earlier.some(key => sameBytes(key.keyData, data.keyData))
				) {
					earlier.push(data)
				}
			}

			ids.slice(1).forEach((id, i) => {
				if (earlier[i] || state[id]) {
					const next = earlier[i] ?? null
					state[id] = next
					write[id] = next
				}
			})
		}
	}

	await keyStore.set({ 'app-state-sync-key': write })
	return replaced
}

/**
 * Stores a shared app-state sync key without losing a different key that was
 * stored earlier under the same id. Earlier keys go to `${id}.1` (replaced
 * most recently) through `${id}.3`; when all are used, the oldest is dropped.
 * Returns true when the key it replaced was kept.
 */
export const storeAppStateSyncKey = async (
	keyStore: SignalKeyStore,
	keyId: string,
	keyData: proto.Message.IAppStateSyncKeyData
) => (await storeAppStateSyncKeys(keyStore, [{ keyId, keyData }])).length > 0

/**
 * The key to encrypt new changes with: the one with the highest epoch, and the lowest device id
 * when two share it (WAWebSyncdKeyManagement). Keys the phone sends again on request can be old.
 */
export const newestAppStateSyncKeyId = (current: string | undefined, received: string[]) => {
	const parse = (keyId: string) => {
		const bytes = Buffer.from(keyId, 'base64')
		return bytes.length === 6 ? { device: bytes.readUInt16BE(0), epoch: bytes.readUInt32BE(2) } : undefined
	}

	return received.reduce((newest: string | undefined, keyId) => {
		const a = newest ? parse(newest) : undefined
		const b = parse(keyId)
		if (!a || !b) return keyId
		return a.epoch > b.epoch || (a.epoch === b.epoch && a.device < b.device) ? newest : keyId
	}, current)
}

type AppStateKeyRequester = (keyIds: string[]) => Promise<unknown>

// The chats layer finds out which keys are missing, but only the message layer above it can ask the phone.
const keyRequesters = new WeakMap<object, AppStateKeyRequester>()

export const registerAppStateKeyRequester = (ev: object, requester: AppStateKeyRequester) => {
	keyRequesters.set(ev, requester)
}

export const requestAppStateKeys = async (ev: object, keyIds: string[]) => keyRequesters.get(ev)?.(keyIds)

/** From about this many records on, a snapshot takes long enough to hold up timers and other connections */
const LONG_SNAPSHOT = 1000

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

/** Reads everything out of a batch and frees it: WASM memory never shrinks, so no two may exist at once */
const takeBatch = (
	batch: AppStateBatch,
	indexValueMap: LTHashState['indexValueMap'],
	hasActions: (version: number) => boolean
) => {
	try {
		const next = reconcileBatch(batch, indexValueMap)
		const actions: (Uint8Array | undefined)[] | undefined = hasActions(next.version) ? batch.actions() : undefined
		return { next, actions }
	} finally {
		batch.free()
	}
}

type TakenBatch = ReturnType<typeof takeBatch>

let lastSnapshot = Promise.resolve()

/**
 * Reads a long snapshot in two steps, and lets the event loop go on before each. Accounts that log in together wait
 * for each other here: otherwise their steps would share one turn, and their batches would be in memory together
 */
const readInSteps = (process: () => TakenBatch, read: (batch: TakenBatch) => void, isActive: () => boolean) => {
	const turn = async () => {
		await nextTurn()
		if (!isActive()) throw new Boom('Connection Closed', { statusCode: DisconnectReason.connectionClosed })
	}

	const result = lastSnapshot.then(async () => {
		await turn()
		const batch = process()
		await turn()
		read(batch)
	})
	lastSnapshot = result.catch(() => {})
	return result
}

/**
 * Reads one page of app state.
 *
 * @param releaseSnapshot - lets go of the decoded records in `page.snapshot` as soon as they are encoded, since they
 * take several times as much memory as the bytes. The page can't be read again then, not even after an error, so this
 * is only for a page that nobody else uses. Otherwise `page` stays as it is.
 * @param isActive - whether the result is still wanted. A long snapshot takes several turns, and this throws in the
 * next one if it isn't.
 */
export const applyAppStatePage = async (
	name: WAPatchName,
	page: AppStatePage,
	initial: LTHashState,
	getKeys: FetchKeys,
	options: RequestInit,
	host: string | undefined,
	verification: { patch: boolean; snapshot: boolean },
	minimumVersion = initial.version,
	releaseSnapshot = false,
	isActive = () => true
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
	const storedKeys = ids.length ? await getKeys(ids.flatMap(getAppStateSyncKeyVersionIds)) : {}
	// every stored version of each key id, the one received last first
	const candidates = new Map<string, Uint8Array[]>()
	for (const id of ids) {
		const versions: Uint8Array[] = []
		for (const versionId of getAppStateSyncKeyVersionIds(id)) {
			const bytes = storedKeys[versionId]?.keyData
			if (bytes?.length && !versions.some(version => sameBytes(version, bytes))) versions.push(bytes)
		}

		if (versions.length) candidates.set(id, versions)
	}

	const valueMacKeys = new Map<Uint8Array, Buffer>()
	const valueMacKeyOf = (bytes: Uint8Array) => {
		let key = valueMacKeys.get(bytes)
		if (!key) {
			key = expandAppStateValueMacKey(bytes)
			valueMacKeys.set(bytes, key)
		}

		return key
	}

	// The processor takes one key per id. When an id has more than one stored
	// version, give it the version whose value MAC matches this batch's records.
	const keysFor = (records: proto.ISyncdMutation[]) => {
		const keys = new Map<string, Uint8Array>()
		for (const [id, versions] of candidates) keys.set(id, versions[0]!)
		const resolved = new Set<string>()
		for (const { record, operation } of records) {
			const keyId = record?.keyId?.id
			const blob = record?.value?.blob
			if (!keyId?.length || !blob || blob.length <= 32) continue

			const id = Buffer.from(keyId).toString('base64')
			const versions = candidates.get(id)
			if (!versions || versions.length < 2 || resolved.has(id)) continue

			const content = Buffer.from(blob)
			const mac = content.subarray(-32)
			const opByte = operation === proto.SyncdMutation.SyncdOperation.REMOVE ? 2 : 1
			const match = versions.find(bytes =>
				sameBytes(generateContentMac(opByte, content.subarray(0, -32), keyId, valueMacKeyOf(bytes)), mac)
			)
			if (match) {
				keys.set(id, match)
				resolved.add(id)
			}
		}

		return keys
	}

	const mutations: ChatMutationMap = Object.create(null)
	const assignments: ChatMutation[] = []
	let state = { ...initial, indexValueMap: { ...initial.indexValueMap } }
	let historicalAssignments = 0
	const isFresh = (version: number) => version > minimumVersion
	const readActions = (actions: (Uint8Array | undefined)[], fresh: boolean, records?: proto.ISyncdMutation[]) => {
		// WASM returns the ordered actions without their operation, so the
		// patch records are the only source. If the counts ever diverge the
		// position mapping is ambiguous and a SET could be read as a REMOVE.
		if (records && records.length !== actions.length) throw new Boom('Ambiguous app-state mutation order')
		for (const [position, bytes] of actions.entries()) {
			const syncAction = decodeSyncActionData(bytes!)
			// a snapshot has thousands, and the decoded one is all that is needed from here on
			actions[position] = undefined
			const index = Buffer.from(syncAction.index ?? []).toString()
			const parts: string[] = JSON.parse(index)
			// Snapshot records carry no operation: a snapshot lists only what
			// exists, so every snapshot action is a SET.
			const operation = records?.[position]?.operation ?? proto.SyncdMutation.SyncdOperation.SET
			if (name === 'regular' && (parts[0] === 'deviceAgent' || parts[0] === 'agentChatAssignment')) {
				// Do not collapse repeated SETs or let an ignored REMOVE mask a SET.
				assignments.push({ syncAction, index: parts, operation })
				if (!fresh) historicalAssignments++
			} else if (fresh) {
				mutations[index] = { syncAction, index: parts, operation }
			}
		}
	}

	const readBatch = ({ next, actions }: TakenBatch, records?: proto.ISyncdMutation[]) => {
		if (actions) readActions(actions, isFresh(next.version), records)
		state = next
	}

	const processBatch = (version: number, indexValueMap: LTHashState['indexValueMap'], process: () => AppStateBatch) => {
		try {
			return takeBatch(process(), indexValueMap, version => name === 'regular' || isFresh(version))
		} catch (error) {
			if (error instanceof Error && error.name === 'AppStateKeyNotFound') {
				const missingKeyIds = ids.filter(id => !candidates.has(id))
				throw new Boom('app-state sync key is missing', { data: { isMissingKey: true, missingKeyIds } })
			}

			if (error instanceof Error && error.name === 'LTHashMismatchError') {
				throw new LTHashMismatchError(name, version)
			}

			throw error
		}
	}

	const encodeSnapshot = (snapshot: proto.ISyncdSnapshot) => ({
		keys: keysFor(
			(snapshot.records ?? []).map(record => ({ record, operation: proto.SyncdMutation.SyncdOperation.SET }))
		),
		bytes: proto.SyncdSnapshot.encode(snapshot).finish()
	})

	if (page.snapshot) {
		const { version } = page.snapshot
		const isLong = (page.snapshot.records?.length ?? 0) >= LONG_SNAPSHOT
		let encoded: ReturnType<typeof encodeSnapshot> | undefined = encodeSnapshot(page.snapshot)
		if (releaseSnapshot) page.snapshot = { version }
		const process = () => {
			const { keys, bytes } = encoded!
			encoded = undefined
			return processBatch(toNumber(version?.version), {}, () =>
				processAppStateSnapshot(name, bytes, keys, verification.snapshot)
			)
		}

		if (isLong) await readInSteps(process, readBatch, isActive)
		else readBatch(process())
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

		const keys = keysFor(patch.mutations)
		const batch = processBatch(toNumber(patch.version?.version), state.indexValueMap, () =>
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
		// the processor skips mutations without a record, so it returns no action for them
		readBatch(batch, patch.mutations?.filter(({ record }) => record) ?? [])
	}

	return { state, mutations, assignments, historicalAssignments }
}
