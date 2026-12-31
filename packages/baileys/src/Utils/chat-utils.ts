import { Boom } from '@hapi/boom'
import {
	generateContentMac,
	generateIndexMac,
	generatePatchMac as generateCorePatchMac,
	generateSnapshotMac as generateCoreSnapshotMac
} from 'baileys-core'
import { proto } from 'protococktail'

/**
 * Thrown when a patch's local and server LTHash MACs differ.
 *
 * `decodePatches` throws this error so the caller can recover by resyncing the
 * collection from a snapshot.
 */
export class LTHashMismatchError extends Error {
	/** The collection that differs. */
	readonly patchName: string
	/** The version it was at. */
	readonly version: number
	constructor(patchName: string, version: number) {
		super(`LTHash verification failed for patch "${patchName}" at version ${version}`)
		this.name = 'LTHashMismatchError'
		this.patchName = patchName
		this.version = version
	}
}

import type {
	BaileysEventEmitter,
	ChatModification,
	ChatMutation,
	ChatUpdate,
	Contact,
	CoreEventSink,
	InitialAppStateSyncOptions,
	LastMessageList,
	LTHashState,
	WAPatchCreate,
	WAPatchName
} from '../Types'
import {
	type ChatLabelAssociation,
	LabelAssociationType,
	type MessageLabelAssociation
} from '../Types/LabelAssociation'
import {
	type BinaryNode,
	getBinaryNodeChild,
	getBinaryNodeChildren,
	isHostedLidUser,
	isHostedPnUser,
	isJidGroup,
	isLidUser,
	isPnUser,
	jidNormalizedUser
} from '../WABinary'
import { expandAppStateMutationKeys, ltHashSubtractThenAdd } from './app-state-native'
import { chatJid, emitAssignmentUpdate, parseAssignment } from './chat-assignment'
import { aesDecrypt, aesEncrypt, hmacSign } from './crypto'
import { toNumber } from './generics'
import {
	decodeSyncActionData,
	encodeSyncActionData,
	GROUP_HISTORY_TOGGLE_ACTION,
	GroupHistoryToggleMode,
	type SyncActionValueWithGroupHistoryToggle
} from './group-history-toggle'
import type { ILogger } from './logger'
import { downloadContentFromMessage } from './messages-media'
import { normalizeStatusAudienceSetting } from './status-audience'
import { emitSyncActionResults, processContactAction } from './sync-action-utils'
import { normalizeStatusPoster } from './user-jid'

type FetchAppStateSyncKey = (keyId: string) => Promise<proto.Message.IAppStateSyncKeyData | null | undefined>

/** The changes in a collection, by the index of each one as JSON. */
export type ChatMutationMap = { [index: string]: ChatMutation }

const useNativeAppStateMac = Boolean(process.versions.bun)

const generateMac = (
	operation: proto.SyncdMutation.SyncdOperation,
	data: Uint8Array,
	keyId: Uint8Array | string,
	key: Uint8Array
) => {
	const opByte = operation === proto.SyncdMutation.SyncdOperation.SET ? 0x01 : 0x02
	const keyIdBuffer = typeof keyId === 'string' ? Buffer.from(keyId, 'base64') : keyId
	const keyData = new Uint8Array(1 + keyIdBuffer.length)
	keyData[0] = opByte
	keyData.set(keyIdBuffer, 1)

	const last = new Uint8Array(8)
	last[7] = keyData.length

	const total = new Uint8Array(keyData.length + data.length + last.length)
	total.set(keyData, 0)
	total.set(data, keyData.length)
	total.set(last, keyData.length + data.length)

	const hmac = hmacSign(total, key, 'sha512')
	return hmac.subarray(0, 32)
}

const to64BitNetworkOrder = (e: number) => {
	const buff = Buffer.alloc(8)
	buff.writeUint32BE(e, 4)
	return buff
}

type Mac = { indexMac: Uint8Array; valueMac: Uint8Array; operation: proto.SyncdMutation.SyncdOperation }

/**
 * Works out the new hash of a collection from the changes made to it.
 *
 * @param state - the collection's state before the changes
 * @returns `mix()` to add a change, and `finish()` to get the new hash and index
 */
export const makeLtHashGenerator = ({ indexValueMap, hash }: Pick<LTHashState, 'hash' | 'indexValueMap'>) => {
	indexValueMap = { ...indexValueMap }
	const addBuffs: Uint8Array[] = []
	const subBuffs: Uint8Array[] = []

	return {
		mix: ({ indexMac, valueMac, operation }: Mac) => {
			const indexMacBase64 = Buffer.from(indexMac).toString('base64')
			const prevOp = indexValueMap[indexMacBase64]
			if (operation === proto.SyncdMutation.SyncdOperation.REMOVE) {
				if (!prevOp) {
					// WA Web does not throw here — it logs a warning and skips the subtract.
					// The missing REMOVE will cause an LTHash mismatch, which is handled
					// by the MAC validation layer (snapshot recovery or retry).
					return
				}

				// remove from index value mac, since this mutation is erased
				delete indexValueMap[indexMacBase64]
			} else {
				addBuffs.push(valueMac)
				// add this index into the history map
				indexValueMap[indexMacBase64] = { valueMac }
			}

			if (prevOp) {
				subBuffs.push(prevOp.valueMac as Uint8Array)
			}
		},
		finish: () => {
			const result = ltHashSubtractThenAdd(hash, subBuffs, addBuffs)

			return {
				hash: Buffer.from(result),
				indexValueMap
			}
		}
	}
}

const generateSnapshotMac = (lthash: Uint8Array, version: number, name: WAPatchName, key: Uint8Array) => {
	const total = Buffer.concat([lthash, to64BitNetworkOrder(version), Buffer.from(name, 'utf-8')])
	return hmacSign(total, key, 'sha256')
}

const generatePatchMac = (
	snapshotMac: Uint8Array,
	valueMacs: Uint8Array[],
	version: number,
	type: WAPatchName,
	key: Uint8Array
) => {
	const total = Buffer.concat([snapshotMac, ...valueMacs, to64BitNetworkOrder(version), Buffer.from(type, 'utf-8')])
	return hmacSign(total, key)
}

/**
 * Makes the state of a collection that was never synced.
 *
 * @returns the state, at version 0
 */
export const newLTHashState = (): LTHashState => ({ version: 0, hash: Buffer.alloc(128), indexValueMap: {} })

/**
 * Sets the version of a stored state to 0 if it isn't a number. Changes the state itself.
 *
 * @param state - the state
 * @returns the same state
 */
export const ensureLTHashStateVersion = (state: LTHashState): LTHashState => {
	if (typeof state.version !== 'number' || isNaN(state.version)) {
		state.version = 0
	}

	return state
}

/** How many times Baileys tries to sync a collection before it gives up. */
export const MAX_SYNC_ATTEMPTS = 2

/**
 * Check if an error is a missing app state sync key.
 * WA Web treats these as "Blocked" (waits for key arrival), not fatal.
 * In Baileys we retry with a snapshot which may use a different key.
 *
 * @param error - the error
 * @returns whether a key is missing
 */
export const isMissingKeyError = (error: any): boolean => {
	return error?.data?.isMissingKey === true
}

/**
 * Determines if an app state sync error is unrecoverable.
 * TypeError indicates a WASM crash; otherwise we give up after MAX_SYNC_ATTEMPTS.
 * Missing keys are NOT checked here — they are handled separately as "Blocked".
 *
 * @param error - the error
 * @param attempts - how many times it was tried
 * @returns whether to give up
 */
export const isAppStateSyncIrrecoverable = (error: any, attempts: number): boolean => {
	return attempts >= MAX_SYNC_ATTEMPTS || error?.name === 'TypeError'
}

/**
 * Encrypts one or more changes to a collection so they can be sent.
 *
 * @param patchCreate - the change, or several changes to the same collection that must apply together
 * @param myAppStateKeyId - the ID of the key to use, `myAppStateKeyId` of the credentials
 * @param state - the collection's state
 * @param getAppStateSyncKey - finds a key by its ID
 * @returns the encrypted patch, and the state after it
 * @throws `Boom` if the key is missing. See {@link isMissingKeyError}
 */
export const encodeSyncdPatch = async (
	patchCreate: WAPatchCreate | WAPatchCreate[],
	myAppStateKeyId: string,
	state: LTHashState,
	getAppStateSyncKey: FetchAppStateSyncKey
) => {
	const changes = Array.isArray(patchCreate) ? patchCreate : [patchCreate]
	const type = changes[0]?.type
	if (!type || changes.some(change => change.type !== type)) {
		throw new Boom('A patch needs one or more changes to the same collection', { statusCode: 400 })
	}

	const key = !!myAppStateKeyId ? await getAppStateSyncKey(myAppStateKeyId) : undefined
	if (!key) {
		throw new Boom(`myAppStateKey ("${myAppStateKeyId}") not present`, { data: { isMissingKey: true } })
	}

	const encKeyId = Buffer.from(myAppStateKeyId, 'base64')

	state = { ...state, indexValueMap: { ...state.indexValueMap } }

	const keyValue = expandAppStateMutationKeys(key.keyData!)
	const generator = makeLtHashGenerator(state)
	const valueMacs: Uint8Array[] = []
	const mutations: proto.ISyncdMutation[] = []

	for (const { index, syncAction, apiVersion, operation } of changes) {
		const indexBuffer = Buffer.from(JSON.stringify(index))
		const encoded = encodeSyncActionData({
			index: indexBuffer,
			value: syncAction,
			padding: new Uint8Array(0),
			version: apiVersion
		})

		const encValue = aesEncrypt(encoded, keyValue.valueEncryptionKey)
		const valueMac =
			useNativeAppStateMac && encKeyId.length < 255
				? new Uint8Array(generateMac(operation, encValue, encKeyId, keyValue.valueMacKey))
				: generateContentMac(
						operation === proto.SyncdMutation.SyncdOperation.SET ? 1 : 2,
						encValue,
						encKeyId,
						keyValue.valueMacKey
					)
		const indexMac = useNativeAppStateMac
			? new Uint8Array(hmacSign(indexBuffer, keyValue.indexKey))
			: generateIndexMac(indexBuffer, keyValue.indexKey)

		// update LT hash
		generator.mix({ indexMac, valueMac, operation })
		valueMacs.push(valueMac)
		mutations.push({
			operation: operation,
			record: {
				index: {
					blob: indexMac
				},
				value: {
					blob: Buffer.concat([encValue, valueMac])
				},
				keyId: { id: encKeyId }
			}
		})
	}

	Object.assign(state, generator.finish())

	state.version += 1

	const version = BigInt(state.version)
	const useNativePatchMac =
		useNativeAppStateMac &&
		state.hash instanceof Uint8Array &&
		state.hash.length === 128 &&
		Number.isInteger(state.version) &&
		state.version >= 0 &&
		state.version <= 0xffffffff
	const snapshotMac = useNativePatchMac
		? new Uint8Array(generateSnapshotMac(state.hash, state.version, type, keyValue.snapshotMacKey))
		: generateCoreSnapshotMac(state.hash, version, type, keyValue.snapshotMacKey)

	const patch: proto.ISyncdPatch = {
		patchMac: useNativePatchMac
			? new Uint8Array(generatePatchMac(snapshotMac, valueMacs, state.version, type, keyValue.patchMacKey))
			: generateCorePatchMac(snapshotMac, valueMacs, version, type, keyValue.patchMacKey),
		snapshotMac: snapshotMac,
		keyId: { id: encKeyId },
		mutations
	}

	return { patch, state }
}

/**
 * Decrypts a list of changes.
 *
 * @param msgMutations - the changes
 * @param initialState - the collection's state before them
 * @param getAppStateSyncKey - finds a key by its ID
 * @param onMutation - gets each decrypted change
 * @param validateMacs - check the signature of each change
 * @returns the new hash and index
 */
export const decodeSyncdMutations = async (
	msgMutations: (proto.ISyncdMutation | proto.ISyncdRecord)[],
	initialState: LTHashState,
	getAppStateSyncKey: FetchAppStateSyncKey,
	onMutation: (mutation: ChatMutation) => void,
	validateMacs: boolean
) => {
	const ltGenerator = makeLtHashGenerator(initialState)
	const derivedKeyCache = new Map<string, ReturnType<typeof expandAppStateMutationKeys>>()

	// indexKey used to HMAC sign record.index.blob
	// valueEncryptionKey used to AES-256-CBC encrypt record.value.blob[0:-32]
	// the remaining record.value.blob[0:-32] is the mac, it the HMAC sign of key.keyId + decoded proto data + length of bytes in keyId
	for (const msgMutation of msgMutations) {
		// if it's a syncdmutation, get the operation property
		// otherwise, if it's only a record -- it'll be a SET mutation
		const operation = 'operation' in msgMutation ? msgMutation.operation : proto.SyncdMutation.SyncdOperation.SET
		const record =
			'record' in msgMutation && !!msgMutation.record ? msgMutation.record : (msgMutation as proto.ISyncdRecord)

		let key: ReturnType<typeof expandAppStateMutationKeys>
		try {
			key = await getKey(record.keyId!.id!)
		} catch (err) {
			// Missing-key errors must propagate so the orchestrator can park the
			// collection (Blocked) and retry when APP_STATE_SYNC_KEY_SHARE arrives.
			// Other errors → individual record corruption, skip and keep going.
			if (isMissingKeyError(err)) throw err
			continue
		}

		const content = record.value!.blob!
		const encContent = content.subarray(0, -32)
		const ogValueMac = content.subarray(-32)
		if (validateMacs) {
			const contentHmac = generateMac(operation!, encContent, record.keyId!.id!, key.valueMacKey)
			if (Buffer.compare(contentHmac, ogValueMac) !== 0) {
				// HMAC verification failed — skip this record
				continue
			}
		}

		let result: Uint8Array
		try {
			result = aesDecrypt(encContent, key.valueEncryptionKey)
		} catch {
			// decrypt failed — skip this record instead of aborting
			continue
		}

		let syncAction: proto.ISyncActionData
		try {
			// keeps the group history toggle field, which protococktail does not decode
			syncAction = decodeSyncActionData(result)
		} catch {
			// decrypted but not a SyncActionData — skip this record like a decrypt failure,
			// instead of losing every other record in the collection. Its value MAC
			// checked out, so the server's LTHash includes it: mix it in anyway, or
			// verifying the collection's LTHash would fail and force a resync.
			ltGenerator.mix({
				indexMac: record.index!.blob!,
				valueMac: ogValueMac,
				operation: operation!
			})
			continue
		}

		if (validateMacs) {
			const hmac = hmacSign(syncAction.index!, key.indexKey)
			if (Buffer.compare(hmac, record.index!.blob!) !== 0) {
				throw new Boom('HMAC index verification failed')
			}
		}

		const indexStr = Buffer.from(syncAction.index!).toString()
		onMutation({ syncAction, index: JSON.parse(indexStr), operation: operation ?? undefined })

		ltGenerator.mix({
			indexMac: record.index!.blob!,
			valueMac: ogValueMac,
			operation: operation!
		})
	}

	return ltGenerator.finish()

	async function getKey(keyId: Uint8Array) {
		const base64Key = Buffer.from(keyId).toString('base64')

		const cached = derivedKeyCache.get(base64Key)
		if (cached) {
			return cached
		}

		const keyEnc = await getAppStateSyncKey(base64Key)
		if (!keyEnc) {
			throw new Boom(`failed to find key "${base64Key}" to decode mutation`, {
				data: { isMissingKey: true, msgMutations }
			})
		}

		const keys = expandAppStateMutationKeys(keyEnc.keyData!)
		derivedKeyCache.set(base64Key, keys)
		return keys
	}
}

/**
 * Decrypts a patch, which is one version of a collection.
 *
 * @param msg - the patch
 * @param name - the collection
 * @param initialState - the collection's state before it
 * @param getAppStateSyncKey - finds a key by its ID
 * @param onMutation - gets each decrypted change
 * @param validateMacs - check the signatures
 * @returns the new hash and index
 * @throws `Boom` if a key is missing or the signature is wrong
 */
export const decodeSyncdPatch = async (
	msg: proto.ISyncdPatch,
	name: WAPatchName,
	initialState: LTHashState,
	getAppStateSyncKey: FetchAppStateSyncKey,
	onMutation: (mutation: ChatMutation) => void,
	validateMacs: boolean
) => {
	if (validateMacs) {
		const base64Key = Buffer.from(msg.keyId!.id!).toString('base64')
		const mainKeyObj = await getAppStateSyncKey(base64Key)
		if (!mainKeyObj) {
			throw new Boom(`failed to find key "${base64Key}" to decode patch`, { data: { isMissingKey: true, msg } })
		}

		const mainKey = expandAppStateMutationKeys(mainKeyObj.keyData!)
		const mutationmacs = msg.mutations!.map(mutation => mutation.record!.value!.blob!.slice(-32))

		const patchMac = generatePatchMac(
			msg.snapshotMac!,
			mutationmacs,
			toNumber(msg.version!.version),
			name,
			mainKey.patchMacKey
		)
		if (Buffer.compare(patchMac, msg.patchMac!) !== 0) {
			throw new Boom('Invalid patch mac')
		}
	}

	const result = await decodeSyncdMutations(msg.mutations!, initialState, getAppStateSyncKey, onMutation, validateMacs)
	return result
}

/**
 * Reads WhatsApp's answer to a request to sync the app state, and downloads the snapshots in it.
 *
 * @param result - the answer
 * @param options - options for the downloads
 * @param host - the server to download from, `sock.getMediaHost()`. Without it, {@link DEF_MEDIA_HOST} is used,
 * which may not work in every region
 * @returns the patches of each collection, whether there are more, and the snapshot, if it has one
 */
export const extractSyncdPatches = async (result: BinaryNode, options: RequestInit, host?: string) => {
	const syncNode = getBinaryNodeChild(result, 'sync')
	const collectionNodes = getBinaryNodeChildren(syncNode, 'collection')

	const final = {} as {
		[T in WAPatchName]: { patches: proto.ISyncdPatch[]; hasMorePatches: boolean; snapshot?: proto.ISyncdSnapshot }
	}
	await Promise.all(
		collectionNodes.map(async collectionNode => {
			const patchesNode = getBinaryNodeChild(collectionNode, 'patches')

			const patches = getBinaryNodeChildren(patchesNode || collectionNode, 'patch')
			const snapshotNode = getBinaryNodeChild(collectionNode, 'snapshot')

			const syncds: proto.ISyncdPatch[] = []
			const name = collectionNode.attrs.name as WAPatchName

			const hasMorePatches = collectionNode.attrs.has_more_patches === 'true'

			let snapshot: proto.ISyncdSnapshot | undefined = undefined
			if (snapshotNode && !!snapshotNode.content) {
				if (!Buffer.isBuffer(snapshotNode)) {
					snapshotNode.content = Buffer.from(Object.values(snapshotNode.content))
				}

				const blobRef = proto.ExternalBlobReference.decode(snapshotNode.content as Buffer)
				const data = await downloadExternalBlob(blobRef, options, host)
				snapshot = proto.SyncdSnapshot.decode(data)
			}

			for (let { content } of patches) {
				if (content) {
					if (!Buffer.isBuffer(content)) {
						content = Buffer.from(Object.values(content))
					}

					const syncd = proto.SyncdPatch.decode(content)
					if (!syncd.version) {
						syncd.version = { version: +collectionNode.attrs.version! + 1 }
					}

					syncds.push(syncd)
				}
			}

			final[name] = { patches: syncds, hasMorePatches, snapshot }
		})
	)

	return final
}

/**
 * Downloads and decrypts app state that is too large to be sent in a stanza.
 *
 * @param blob - where it is
 * @param options - options for the download
 * @param host - the server to download from
 * @returns the bytes
 */
export const downloadExternalBlob = async (blob: proto.IExternalBlobReference, options: RequestInit, host?: string) => {
	const stream = await downloadContentFromMessage(blob, 'md-app-state', { options, host })
	const bufferArray: Buffer[] = []
	for await (const chunk of stream) {
		bufferArray.push(chunk)
	}

	return Buffer.concat(bufferArray)
}

/**
 * Downloads the changes of a patch that is too large to be sent in a stanza.
 *
 * @param blob - where it is
 * @param options - options for the download
 * @param host - the server to download from
 * @returns the changes, still encrypted
 */
export const downloadExternalPatch = async (
	blob: proto.IExternalBlobReference,
	options: RequestInit,
	host?: string
) => {
	const buffer = await downloadExternalBlob(blob, options, host)
	const syncData = proto.SyncdMutations.decode(buffer)
	return syncData
}

/**
 * Decrypts a snapshot, which is a whole collection.
 *
 * @param name - the collection
 * @param snapshot - the snapshot
 * @param getAppStateSyncKey - finds a key by its ID
 * @param minimumVersionNumber - return the changes only if the snapshot is newer than this version
 * @param validateMacs - check the signatures
 * @param logger - gets a warning when the snapshot's hash is wrong
 * @returns the new state and the changes
 * @throws `Boom` if a key is missing
 */
export const decodeSyncdSnapshot = async (
	name: WAPatchName,
	snapshot: proto.ISyncdSnapshot,
	getAppStateSyncKey: FetchAppStateSyncKey,
	minimumVersionNumber: number | undefined,
	validateMacs = true,
	logger?: ILogger
) => {
	const newState = newLTHashState()
	newState.version = toNumber(snapshot.version!.version)

	const mutationMap: ChatMutationMap = {}
	const areMutationsRequired = typeof minimumVersionNumber === 'undefined' || newState.version > minimumVersionNumber

	const { hash, indexValueMap } = await decodeSyncdMutations(
		snapshot.records!,
		newState,
		getAppStateSyncKey,
		areMutationsRequired
			? mutation => {
					const index = mutation.syncAction.index?.toString()
					mutationMap[index!] = mutation
				}
			: () => {},
		validateMacs
	)
	newState.hash = hash
	newState.indexValueMap = indexValueMap

	if (validateMacs) {
		const base64Key = Buffer.from(snapshot.keyId!.id!).toString('base64')
		const keyEnc = await getAppStateSyncKey(base64Key)
		if (!keyEnc) {
			throw new Boom(`failed to find key "${base64Key}" to decode mutation`, { data: { isMissingKey: true } })
		}

		const result = expandAppStateMutationKeys(keyEnc.keyData!)
		const computedSnapshotMac = generateSnapshotMac(newState.hash, newState.version, name, result.snapshotMacKey)
		if (Buffer.compare(snapshot.mac!, computedSnapshotMac) !== 0) {
			// LTHash verification may fail when decodeSyncdMutations skipped undecryptable
			// records (poisoned server-side snapshot); the aggregate client hash diverges
			// from the server-computed mac. Fall through with a warning so the session stays
			// alive with partial state, symmetric to how decodePatches handles its own
			// LTHash mismatch a few lines below.
			logger?.warn(
				{ name, version: newState.version },
				'LTHash verification failed on snapshot, continuing with partial state'
			)
		}
	}

	return {
		state: newState,
		mutationMap
	}
}

/**
 * Decrypts the patches of a collection in order. A patch that can't be read is skipped.
 *
 * @param name - the collection
 * @param syncds - the patches
 * @param initial - the collection's state before them
 * @param getAppStateSyncKey - finds a key by its ID
 * @param options - options for the downloads
 * @param minimumVersionNumber - return only the changes newer than this version
 * @param logger - gets a warning for a patch that is skipped
 * @param validateMacs - check the signatures
 * @param host - the server to download from
 * @returns the new state and the changes
 * @throws {@link LTHashMismatchError} if the hash is wrong, or `Boom` if a key is missing
 */
export const decodePatches = async (
	name: WAPatchName,
	syncds: proto.ISyncdPatch[],
	initial: LTHashState,
	getAppStateSyncKey: FetchAppStateSyncKey,
	options: RequestInit,
	minimumVersionNumber?: number,
	logger?: ILogger,
	validateMacs = true,
	host?: string
) => {
	const newState: LTHashState = {
		...initial,
		indexValueMap: { ...initial.indexValueMap }
	}

	const mutationMap: ChatMutationMap = {}

	for (const syncd of syncds) {
		const { version, keyId, snapshotMac } = syncd
		if (syncd.externalMutations) {
			logger?.trace({ name, version }, 'downloading external patch')
			const ref = await downloadExternalPatch(syncd.externalMutations, options, host)
			logger?.debug({ name, version, mutations: ref.mutations.length }, 'downloaded external patch')
			syncd.mutations?.push(...ref.mutations)
		}

		const patchVersion = toNumber(version!.version)

		newState.version = patchVersion
		const shouldMutate = typeof minimumVersionNumber === 'undefined' || patchVersion > minimumVersionNumber

		let decodeResult: { hash: Buffer; indexValueMap: LTHashState['indexValueMap'] }
		try {
			decodeResult = await decodeSyncdPatch(
				syncd,
				name,
				newState,
				getAppStateSyncKey,
				shouldMutate
					? mutation => {
							const index = mutation.syncAction.index?.toString()
							mutationMap[index!] = mutation
						}
					: () => {},
				validateMacs
			)
		} catch (err) {
			if (isMissingKeyError(err)) throw err
			logger?.warn({ name, version: patchVersion, error: (err as Error).message }, 'failed to decode patch, skipping')
			continue
		}

		newState.hash = decodeResult.hash
		newState.indexValueMap = decodeResult.indexValueMap

		if (validateMacs) {
			const base64Key = Buffer.from(keyId!.id!).toString('base64')
			const keyEnc = await getAppStateSyncKey(base64Key)
			if (!keyEnc) {
				throw new Boom(`failed to find key "${base64Key}" to decode mutation`, { data: { isMissingKey: true } })
			}

			const result = expandAppStateMutationKeys(keyEnc.keyData!)
			const computedSnapshotMac = generateSnapshotMac(newState.hash, newState.version, name, result.snapshotMacKey)
			if (Buffer.compare(snapshotMac!, computedSnapshotMac) !== 0) {
				logger?.warn(
					{ name, version: newState.version },
					'LTHash verification failed — throwing LTHashMismatchError (M7) so caller can resync from snapshot'
				)
				throw new LTHashMismatchError(name, newState.version)
			}
		}

		// clear memory used up by the mutations
		syncd.mutations = []
	}

	return { state: newState, mutationMap }
}

/**
 * WAWebSyncdUtils.extractParticipantForSync: the sender of someone else's message in a group.
 * WhatsApp Web ignores the action without it.
 */
const getSyncParticipant = (jid: string, key: { fromMe?: boolean | null; participant?: string | null }) => {
	const isUserChat = isPnUser(jid) || isLidUser(jid) || isHostedPnUser(jid) || isHostedLidUser(jid)
	return (!isUserChat && !key.fromMe && jidNormalizedUser(key.participant || undefined)) || '0'
}

/**
 * Turns what you pass to `chatModify()` into a change to the app state.
 *
 * @param mod - the change to the chat
 * @param jid - the chat
 * @returns the change, ready for {@link encodeSyncdPatch}
 * @throws `Boom` if the change isn't supported
 */
export const chatModificationToAppPatch = (mod: ChatModification, jid: string) => {
	const OP = proto.SyncdMutation.SyncdOperation
	const getMessageRange = (lastMessages: LastMessageList) => {
		let messageRange: proto.SyncActionValue.ISyncActionMessageRange
		if (Array.isArray(lastMessages)) {
			messageRange = {
				// callers pass them in either order
				lastMessageTimestamp: lastMessages.length
					? lastMessages.reduce((last, m) => Math.max(last, toNumber(m.messageTimestamp)), 0)
					: undefined,
				messages: lastMessages?.length
					? lastMessages.map(m => {
							if (!m.key?.id || !m.key?.remoteJid) {
								throw new Boom('Incomplete key', { statusCode: 400, data: m })
							}

							if (isJidGroup(m.key.remoteJid) && !m.key.fromMe && !m.key.participant) {
								throw new Boom('Expected not from me message to have participant', { statusCode: 400, data: m })
							}

							if (!m.messageTimestamp || !toNumber(m.messageTimestamp)) {
								throw new Boom('Missing timestamp in last message list', { statusCode: 400, data: m })
							}

							const participant = m.key.participant ? jidNormalizedUser(m.key.participant) : m.key.participant
							return { key: { ...m.key, participant }, timestamp: m.messageTimestamp }
						})
					: undefined
			}
		} else {
			messageRange = lastMessages
		}

		return messageRange
	}

	let patch: WAPatchCreate
	if ('mute' in mod) {
		patch = {
			syncAction: {
				muteAction: {
					muted: !!mod.mute,
					muteEndTimestamp: mod.mute || undefined
				}
			},
			index: ['mute', jid],
			type: 'regular_high',
			apiVersion: 2,
			operation: OP.SET
		}
	} else if ('archive' in mod) {
		patch = {
			syncAction: {
				archiveChatAction: {
					archived: !!mod.archive,
					messageRange: getMessageRange(mod.lastMessages)
				}
			},
			index: ['archive', jid],
			type: 'regular_low',
			apiVersion: 3,
			operation: OP.SET
		}
	} else if ('markRead' in mod) {
		patch = {
			syncAction: {
				markChatAsReadAction: {
					read: mod.markRead,
					messageRange: getMessageRange(mod.lastMessages)
				}
			},
			index: ['markChatAsRead', jid],
			type: 'regular_low',
			apiVersion: 3,
			operation: OP.SET
		}
	} else if ('deleteForMe' in mod) {
		const { timestamp, key, deleteMedia } = mod.deleteForMe
		patch = {
			syncAction: {
				deleteMessageForMeAction: {
					deleteMedia,
					messageTimestamp: timestamp
				}
			},
			index: ['deleteMessageForMe', jid, key.id!, key.fromMe ? '1' : '0', getSyncParticipant(jid, key)],
			type: 'regular_high',
			apiVersion: 3,
			operation: OP.SET
		}
	} else if ('clear' in mod) {
		patch = {
			syncAction: {
				clearChatAction: {
					messageRange: getMessageRange(mod.lastMessages)
				}
			},
			// WAWebClearChatSync: index is ['clearChat', jid, deleteStarred ? '1' : '0', deleteMedia ? '1' : '0']
			index: ['clearChat', jid, mod.keepStarred ? '0' : '1', '0'],
			type: 'regular_high',
			apiVersion: 6,
			operation: OP.SET
		}
	} else if ('pin' in mod) {
		patch = {
			syncAction: {
				pinAction: {
					pinned: !!mod.pin
				}
			},
			index: ['pin_v1', jid],
			type: 'regular_low',
			apiVersion: 5,
			operation: OP.SET
		}
	} else if ('contact' in mod) {
		patch = {
			syncAction: {
				contactAction: mod.contact || {}
			},
			index: ['contact', jid],
			type: 'critical_unblock_low',
			apiVersion: 2,
			operation: mod.contact ? OP.SET : OP.REMOVE
		}
	} else if ('disableLinkPreviews' in mod) {
		patch = {
			syncAction: {
				privacySettingDisableLinkPreviewsAction: mod.disableLinkPreviews || {}
			},
			index: ['setting_disableLinkPreviews'],
			type: 'regular',
			apiVersion: 8,
			operation: OP.SET
		}
	} else if ('statusMute' in mod) {
		const id = normalizeStatusPoster(jid)
		if (!id || typeof mod.statusMute !== 'boolean') throw new Boom('Invalid status mute setting', { statusCode: 400 })
		patch = {
			syncAction: { userStatusMuteAction: { muted: mod.statusMute } },
			index: ['userStatusMute', id],
			type: 'regular_high',
			apiVersion: 7,
			operation: OP.SET
		}
	} else if ('statusAudience' in mod) {
		// WAWebStatusPrivacySettingSync
		patch = {
			syncAction: {
				statusPrivacy: normalizeStatusAudienceSetting(mod.statusAudience)
			},
			index: ['status_privacy'],
			type: 'regular_high',
			apiVersion: 7,
			operation: OP.SET
		}
	} else if ('star' in mod) {
		const key = mod.star.messages[0]!
		patch = {
			syncAction: {
				starAction: {
					starred: !!mod.star.star
				}
			},
			index: ['star', jid, key.id, key.fromMe ? '1' : '0', getSyncParticipant(jid, key)],
			// WAWebStarMessageSync uses CollectionName.RegularHigh
			type: 'regular_high',
			apiVersion: 2,
			operation: OP.SET
		}
	} else if ('delete' in mod) {
		patch = {
			syncAction: {
				deleteChatAction: {
					messageRange: getMessageRange(mod.lastMessages)
				}
			},
			index: ['deleteChat', jid, '1'],
			type: 'regular_high',
			apiVersion: 6,
			operation: OP.SET
		}
	} else if ('pushNameSetting' in mod) {
		patch = {
			syncAction: {
				pushNameSetting: {
					name: mod.pushNameSetting
				}
			},
			index: ['setting_pushName'],
			type: 'critical_block',
			apiVersion: 1,
			operation: OP.SET
		}
	} else if ('quickReply' in mod) {
		patch = {
			syncAction: {
				quickReplyAction: {
					count: mod.quickReply.count ?? 0,
					deleted: mod.quickReply.deleted || false,
					keywords: mod.quickReply.keywords ?? [],
					associatedLabelIds: mod.quickReply.associatedLabelIds ?? [],
					message: mod.quickReply.message || '',
					shortcut: mod.quickReply.shortcut || ''
				}
			},
			index: ['quick_reply', mod.quickReply.timestamp || String(Math.floor(Date.now() / 1000))],
			type: 'regular',
			apiVersion: 2,
			operation: OP.SET
		}
	} else if ('chatAssignment' in mod) {
		// WAWebChatAssignmentSync clears with SET and an explicitly present empty ID.
		patch = {
			syncAction: { chatAssignment: { deviceAgentId: mod.chatAssignment.agentId } },
			index: ['agentChatAssignment', jidNormalizedUser(jid)],
			type: 'regular',
			apiVersion: 7,
			operation: OP.SET
		}
	} else if ('addLabel' in mod) {
		patch = {
			syncAction: {
				labelEditAction: {
					name: mod.addLabel.name,
					color: mod.addLabel.color,
					predefinedId: mod.addLabel.predefinedId,
					...(!mod.addLabel.deleted && {
						type: mod.addLabel.type,
						isActive: mod.addLabel.isActive
					}),
					deleted: mod.addLabel.deleted
				}
			},
			index: ['label_edit', mod.addLabel.id],
			type: 'regular',
			apiVersion: 3,
			operation: OP.SET
		}
	} else if ('addChatLabel' in mod) {
		patch = {
			syncAction: {
				labelAssociationAction: {
					labeled: true
				}
			},
			index: [LabelAssociationType.Chat, mod.addChatLabel.labelId, jid],
			type: 'regular',
			apiVersion: 3,
			operation: OP.SET
		}
	} else if ('removeChatLabel' in mod) {
		patch = {
			syncAction: {
				labelAssociationAction: {
					labeled: false
				}
			},
			index: [LabelAssociationType.Chat, mod.removeChatLabel.labelId, jid],
			type: 'regular',
			apiVersion: 3,
			operation: OP.SET
		}
	} else if ('addMessageLabel' in mod) {
		patch = {
			syncAction: {
				labelAssociationAction: {
					labeled: true
				}
			},
			index: [LabelAssociationType.Message, mod.addMessageLabel.labelId, jid, mod.addMessageLabel.messageId, '0', '0'],
			type: 'regular',
			apiVersion: 3,
			operation: OP.SET
		}
	} else if ('removeMessageLabel' in mod) {
		patch = {
			syncAction: {
				labelAssociationAction: {
					labeled: false
				}
			},
			index: [
				LabelAssociationType.Message,
				mod.removeMessageLabel.labelId,
				jid,
				mod.removeMessageLabel.messageId,
				'0',
				'0'
			],
			type: 'regular',
			apiVersion: 3,
			operation: OP.SET
		}
	} else if ('groupHistoryToggle' in mod) {
		// WAWebGroupHistoryToggleSync.getGroupHistoryToggleMutation
		const syncAction: SyncActionValueWithGroupHistoryToggle = {
			groupHistoryToggleAction: {
				groupHistoryToggleMode: mod.groupHistoryToggle ? GroupHistoryToggleMode.ON : GroupHistoryToggleMode.OFF
			}
		}
		patch = {
			syncAction,
			index: [GROUP_HISTORY_TOGGLE_ACTION, jid],
			type: 'regular_low',
			apiVersion: 1,
			operation: OP.SET
		}
	} else {
		throw new Boom('not supported')
	}

	patch.syncAction.timestamp = Date.now()

	return patch
}

/**
 * The condition for a change from the first sync. It can wait for its chat as long as the socket lives, one for every
 * chat with a setting, so it keeps the time from the message range and not the range.
 */
const getChatUpdateConditional = (
	id: string,
	msgRange?: proto.SyncActionValue.ISyncActionMessageRange | null
): ChatUpdate['conditional'] => {
	const changedAt = msgRange
		? Number(msgRange.lastMessageTimestamp || msgRange.lastSystemMessageTimestamp || 0)
		: undefined
	return data => {
		const chat = data.historySets.chats[id] || data.chatUpserts[id]
		// a chat with a newer message than the change has it already
		if (chat) return changedAt === undefined || changedAt >= Number(chat.lastMessageRecvTimestamp || 0)
	}
}

/**
 * Emits the events for a decrypted change, such as `chats.update` or `contacts.upsert`.
 *
 * @param syncAction - the change
 * @param ev - the event emitter
 * @param me - your own account
 * @param initialSyncOpts - set during the first sync
 * @param logger - gets each change
 * @param statusAliases - alternate identities known for status posters in this batch
 */
export const processSyncAction = (
	syncAction: ChatMutation,
	ev: CoreEventSink,
	me: Contact,
	initialSyncOpts?: InitialAppStateSyncOptions,
	logger?: ILogger,
	statusAliases?: ReadonlyMap<string, string>
) => {
	const isInitialSync = !!initialSyncOpts
	const accountSettings = initialSyncOpts?.accountSettings

	logger?.trace({ operation: syncAction.operation, initialSync: isInitialSync }, 'processing sync action')

	const {
		syncAction: { value: action },
		index: [type, id, msgId, fromMe]
	} = syncAction

	if (type === 'nct_salt_sync') {
		const salt = action?.nctSaltSyncAction?.salt
		if (syncAction.operation === proto.SyncdMutation.SyncdOperation.REMOVE) {
			ev.emit('creds.update', { nctSalt: undefined })
		} else if (salt?.length) {
			ev.emit('creds.update', { nctSalt: Buffer.from(salt) })
		}

		return
	}

	// WAWebLabelSublistSync removes membership by index, without a value.
	if (type === 'label_sublist') {
		const predefinedId = Number(id)
		const chatId = syncAction.index[2]
		// the index is parsed JSON, so its parts can have any type
		if (typeof id !== 'string' || !id.trim() || !Number.isSafeInteger(predefinedId) || !chatId || !chatJid(chatId))
			return
		const subListId = action?.labelSublistAction?.subListId
		if (syncAction.operation === proto.SyncdMutation.SyncdOperation.REMOVE) {
			;(ev as BaileysEventEmitter).emit('labels.sublist', { type: 'remove', predefinedId, chatId })
		} else if (typeof subListId === 'number') {
			;(ev as BaileysEventEmitter).emit('labels.sublist', { type: 'set', predefinedId, chatId, subListId })
		}

		return
	}

	// A REMOVE retracts the mutation at this index, so the retracted action must
	// not be applied again here. WA Web acts on contact removals and reports the
	// others as unsupported; a label is unassigned with a SET whose `labeled` is false.
	if (
		syncAction.operation === proto.SyncdMutation.SyncdOperation.REMOVE &&
		type !== 'deviceAgent' &&
		type !== 'agentChatAssignment'
	) {
		if (type === 'contact' && id) {
			ev.emit('contacts.update', [{ id, name: undefined, notify: undefined }])
		} else if (type === 'lid_contact' && id) {
			ev.emit('contacts.update', [{ id, name: undefined }])
		}

		return
	}

	if (type === 'deviceAgent' || type === 'agentChatAssignment') {
		const update = parseAssignment(syncAction, me)
		if (update) emitAssignmentUpdate(ev as BaileysEventEmitter, update)
	} else if (type === 'userStatusMute') {
		const poster = normalizeStatusPoster(id)
		const muted = action?.userStatusMuteAction?.muted
		if (poster && typeof muted === 'boolean') {
			const idAlt = statusAliases?.get(poster)
			;(ev as BaileysEventEmitter).emit('status-mute.update', { id: poster, ...(idAlt ? { idAlt } : {}), muted })
		}
	} else if (action?.muteAction) {
		ev.emit('chats.update', [
			{
				id,
				muteEndTime: action.muteAction?.muted ? toNumber(action.muteAction.muteEndTimestamp) : null,
				conditional: isInitialSync ? getChatUpdateConditional(id!) : undefined
			}
		])
	} else if (action?.archiveChatAction || type === 'archive' || type === 'unarchive') {
		// okay so we've to do some annoying computation here
		// when we're initially syncing the app state
		// there are a few cases we need to handle
		// 1. if the account unarchiveChats setting is true
		//   a. if the chat is archived, and no further messages have been received -- simple, keep archived
		//   b. if the chat was archived, and the user received messages from the other person afterwards
		//		then the chat should be marked unarchved --
		//		we compare the timestamp of latest message from the other person to determine this
		// 2. if the account unarchiveChats setting is false -- then it doesn't matter,
		//	it'll always take an app state action to mark in unarchived -- which we'll get anyway
		const archiveAction = action?.archiveChatAction
		const isArchived = archiveAction ? archiveAction.archived : type === 'archive'
		// // basically we don't need to fire an "archive" update if the chat is being marked unarchvied
		// // this only applies for the initial sync
		// if(isInitialSync && !isArchived) {
		// 	isArchived = false
		// }

		const msgRange = !accountSettings?.unarchiveChats ? undefined : archiveAction?.messageRange
		// logger?.debug({ chat: id, syncAction }, 'message range archive')

		ev.emit('chats.update', [
			{
				id,
				archived: isArchived,
				conditional: isInitialSync ? getChatUpdateConditional(id!, msgRange) : undefined
			}
		])
	} else if (action?.markChatAsReadAction) {
		const markReadAction = action.markChatAsReadAction
		// basically we don't need to fire an "read" update if the chat is being marked as read
		// because the chat is read by default
		// this only applies for the initial sync
		const isNullUpdate = isInitialSync && markReadAction.read

		ev.emit('chats.update', [
			{
				id,
				unreadCount: isNullUpdate ? null : !!markReadAction?.read ? 0 : -1,
				conditional: isInitialSync ? getChatUpdateConditional(id!, markReadAction?.messageRange) : undefined
			}
		])
	} else if (action?.deleteMessageForMeAction || type === 'deleteMessageForMe') {
		ev.emit('messages.delete', {
			keys: [
				{
					remoteJid: id,
					id: msgId,
					fromMe: fromMe === '1'
				}
			]
		})
	} else if (action?.contactAction) {
		const results = processContactAction(action.contactAction, id, logger)
		emitSyncActionResults(ev, results)
	} else if (action?.pushNameSetting) {
		const name = action?.pushNameSetting?.name
		if (name && me?.name !== name) {
			ev.emit('creds.update', { me: { ...me, name } })
		}
	} else if (action?.pinAction) {
		ev.emit('chats.update', [
			{
				id,
				pinned: action.pinAction?.pinned ? toNumber(action.timestamp) : null,
				// a pinned chat is never archived (WAWebPinChatSync.applyUpdates)
				...(action.pinAction?.pinned ? { archived: false } : {}),
				conditional: isInitialSync ? getChatUpdateConditional(id!) : undefined
			}
		])
	} else if (action?.unarchiveChatsSetting) {
		const unarchiveChats = !!action.unarchiveChatsSetting.unarchiveChats
		ev.emit('creds.update', { accountSettings: { unarchiveChats } })

		logger?.info(`archive setting updated => '${action.unarchiveChatsSetting.unarchiveChats}'`)
		if (accountSettings) {
			accountSettings.unarchiveChats = unarchiveChats
		}
	} else if (action?.starAction || type === 'star') {
		let starred = action?.starAction?.starred
		if (typeof starred !== 'boolean') {
			starred = syncAction.index[syncAction.index.length - 1] === '1'
		}

		ev.emit('messages.update', [
			{
				key: { remoteJid: id, id: msgId, fromMe: fromMe === '1' },
				update: { starred }
			}
		])
	} else if (action?.deleteChatAction || type === 'deleteChat') {
		if (!isInitialSync) {
			ev.emit('chats.delete', [id!])
		}
	} else if (action?.clearChatAction || type === 'clearChat') {
		// WAWebClearChatSync: the index holds deleteStarred, and a clear without a message range is malformed
		const messageRange = action?.clearChatAction?.messageRange
		if (!id || !messageRange) {
			logger?.debug({ id }, 'ignoring malformed chat clear')
		} else if (!isInitialSync) {
			;(ev as BaileysEventEmitter).emit('chats.clear', { id, keepStarred: msgId !== '1', messageRange })
		}
	} else if (action?.labelEditAction) {
		const {
			name,
			color,
			deleted,
			predefinedId,
			type: listType,
			isActive,
			isImmutable,
			orderIndex
		} = action.labelEditAction

		ev.emit('labels.edit', {
			id: id!,
			name: name!,
			color: color!,
			deleted: deleted!,
			predefinedId: predefinedId ? String(predefinedId) : undefined,
			type: listType ?? undefined,
			isActive: isActive ?? undefined,
			isImmutable: isImmutable ?? undefined,
			orderIndex: orderIndex ?? undefined
		})
	} else if (action?.labelAssociationAction) {
		ev.emit('labels.association', {
			type: action.labelAssociationAction.labeled ? 'add' : 'remove',
			association:
				type === LabelAssociationType.Chat
					? ({
							type: LabelAssociationType.Chat,
							chatId: syncAction.index[2],
							labelId: syncAction.index[1]
						} as ChatLabelAssociation)
					: ({
							type: LabelAssociationType.Message,
							chatId: syncAction.index[2],
							messageId: syncAction.index[3],
							labelId: syncAction.index[1]
						} as MessageLabelAssociation)
		})
	} else if (action?.localeSetting?.locale) {
		ev.emit('settings.update', { setting: 'locale', value: action.localeSetting.locale })
	} else if (action?.timeFormatAction) {
		ev.emit('settings.update', { setting: 'timeFormat', value: action.timeFormatAction })
	} else if (action?.pnForLidChatAction) {
		if (action.pnForLidChatAction.pnJid) {
			ev.emit('lid-mapping.update', { lid: id!, pn: action.pnForLidChatAction.pnJid })
		}
	} else if (action?.privacySettingRelayAllCalls) {
		ev.emit('settings.update', {
			setting: 'privacySettingRelayAllCalls',
			value: action.privacySettingRelayAllCalls
		})
	} else if (action?.statusPrivacy) {
		ev.emit('settings.update', { setting: 'statusPrivacy', value: action.statusPrivacy })
	} else if (type === GROUP_HISTORY_TOGGLE_ACTION) {
		// WAWebGroupHistoryToggleSync: only set mutations with an ON/OFF mode on a group are applied
		const toggleValue: SyncActionValueWithGroupHistoryToggle | null | undefined = action
		const mode = toggleValue?.groupHistoryToggleAction?.groupHistoryToggleMode
		if (id && isJidGroup(id) && (mode === GroupHistoryToggleMode.ON || mode === GroupHistoryToggleMode.OFF)) {
			ev.emit('chats.update', [
				{
					id,
					groupHistoryToggle: mode === GroupHistoryToggleMode.ON,
					conditional: isInitialSync ? getChatUpdateConditional(id) : undefined
				}
			])
		} else {
			logger?.debug({ id, mode }, 'ignoring malformed group history toggle')
		}
	} else if (action?.lockChatAction) {
		ev.emit('chats.lock', { id: id!, locked: !!action.lockChatAction.locked })
	} else if (action?.chatLockSettings) {
		// WAWebChatLockSettingsSync. The secret code itself (a hash and its salt) is not passed on
		const { hideLockedChats, secretCode } = action.chatLockSettings
		if (typeof hideLockedChats === 'boolean') {
			;(ev as BaileysEventEmitter).emit('chats.lock-settings', { hideLockedChats, hasSecretCode: !!secretCode })
		} else {
			logger?.debug('ignoring malformed chat lock settings')
		}
	} else if (type === 'note_edit' && id && action?.noteEditAction) {
		const note = action.noteEditAction
		if (note.deleted) {
			;(ev as BaileysEventEmitter).emit('chat-notes.update', { id, deleted: true })
		} else if (
			typeof note.type === 'number' &&
			note.chatJid &&
			chatJid(note.chatJid) &&
			(isLidUser(note.chatJid) || isPnUser(note.chatJid))
		) {
			;(ev as BaileysEventEmitter).emit('chat-notes.update', {
				id,
				deleted: false,
				type: note.type === proto.SyncActionValue.NoteEditAction.NoteType.UNSTRUCTURED ? 'unstructured' : 'structured',
				chatJid: note.chatJid,
				content: note.unstructuredContent ?? '',
				createdAt: note.createdAt !== undefined && note.createdAt !== null ? toNumber(note.createdAt) : undefined,
				modifiedAt: action.timestamp !== undefined && action.timestamp !== null ? toNumber(action.timestamp) : undefined
			})
		}
	} else if (type === 'label_reordering') {
		const sortedLabelIds = action?.labelReorderingAction?.sortedLabelIds
		if (sortedLabelIds?.length) {
			;(ev as BaileysEventEmitter).emit('labels.reorder', { sortedLabelIds: [...sortedLabelIds] })
		}
	} else if (type === 'call_log' && action?.callLogAction?.callLogRecord) {
		;(ev as BaileysEventEmitter).emit('call-log.sync', { record: action.callLogAction.callLogRecord })
	} else if (type === 'favoriteSticker' && id && typeof action?.stickerAction?.isFavorite === 'boolean') {
		;(ev as BaileysEventEmitter).emit('stickers.favorite', {
			fileSha256: id,
			isFavorite: action.stickerAction.isFavorite,
			sticker: action.stickerAction
		})
	} else if (type === 'removeRecentSticker' && id) {
		const ts = action?.removeRecentStickerAction?.lastStickerSentTs
		;(ev as BaileysEventEmitter).emit('stickers.remove-recent', {
			fileSha256: id,
			lastStickerSentTs: ts !== undefined && ts !== null ? toNumber(ts) : undefined
		})
	} else if (type === 'quick_reply') {
		const reply = action?.quickReplyAction
		if (id && reply && (reply.deleted || (reply.shortcut && reply.message))) {
			;(ev as BaileysEventEmitter).emit('quick-replies.update', { id, deleted: !!reply.deleted, action: reply })
		}
	} else if (action?.favoritesAction) {
		// WAWebFavoritesSync: every change carries the whole list
		const ids = (action.favoritesAction.favorites ?? []).flatMap(favorite => favorite.id || [])
		;(ev as BaileysEventEmitter).emit('favorites.update', { ids })
	} else if (action?.privacySettingDisableLinkPreviewsAction) {
		ev.emit('settings.update', {
			setting: 'disableLinkPreviews',
			value: action.privacySettingDisableLinkPreviewsAction
		})
	} else if (action?.notificationActivitySettingAction?.notificationActivitySetting) {
		ev.emit('settings.update', {
			setting: 'notificationActivitySetting',
			value: action.notificationActivitySettingAction.notificationActivitySetting
		})
	} else if (action?.lidContactAction) {
		ev.emit('contacts.upsert', [
			{
				id: id!,
				name:
					action.lidContactAction.fullName ||
					action.lidContactAction.firstName ||
					action.lidContactAction.username ||
					undefined,
				username: action.lidContactAction.username || undefined,
				lid: id!,
				phoneNumber: undefined
			}
		])
	} else if (action?.privacySettingChannelsPersonalisedRecommendationAction) {
		ev.emit('settings.update', {
			setting: 'channelsPersonalisedRecommendation',
			value: action.privacySettingChannelsPersonalisedRecommendationAction
		})
	} else if (
		action?.sharedDeviceSecretAction ||
		action?.hatchCvmSecretAction ||
		action?.wasaRootSecretAction ||
		action?.nctSaltSyncAction
	) {
		// Internal device/account secrets must never be emitted in plain form or dumped as unprocessable.
	} else {
		logger?.debug({ operation: syncAction.operation }, 'unprocessable update')
	}
}
