import * as core from 'baileys-core'
import { isSignalError, SignalError } from 'libsignal'
import { INITIAL_PREKEY_COUNT, KEY_BUNDLE_TYPE } from '../Defaults'
import type { SignalRepositoryWithLIDStore } from '../Types'
import type {
	AuthenticationCreds,
	AuthenticationState,
	KeyPair,
	SignalIdentity,
	SignalKeyStore,
	SignedKeyPair
} from '../Types/Auth'
import {
	assertNodeErrorFree,
	type BinaryNode,
	type FullJid,
	getBinaryNodeChild,
	getBinaryNodeChildBuffer,
	getBinaryNodeChildren,
	getBinaryNodeChildUInt,
	getServerFromDomainType,
	jidDecode,
	S_WHATSAPP_NET,
	WADeviceId,
	WAJIDDomains
} from '../WABinary'
import type { DeviceListData, ParsedDeviceInfo, USyncQueryResultList } from '../WAUSync'
import { Curve, generateSignalPubKey } from './crypto'
import { encodeBigEndian } from './generics'
import { endKeyRequest, keyRequests } from './key-requests'
import { hasNativeX25519KeyPair } from './x25519-native'

function chunk<T>(array: T[], size: number): T[][] {
	const chunks: T[][] = []
	for (let i = 0; i < array.length; i += size) {
		chunks.push(array.slice(i, i + size))
	}

	return chunks
}

/**
 * Builds the identity of an account's phone.
 *
 * @param wid - the account's JID
 * @param accountSignatureKey - the account's public key
 * @returns the identity
 */
export const createSignalIdentity = (wid: string, accountSignatureKey: Uint8Array): SignalIdentity => {
	return {
		identifier: { name: wid, deviceId: 0 },
		identifierKey: generateSignalPubKey(accountSignatureKey)
	}
}

/**
 * Reads a range of pre-keys.
 *
 * @param store - the key store
 * @param min - the first ID
 * @param limit - the ID to stop before
 * @returns the keys by ID
 */
export const getPreKeys = async ({ get }: SignalKeyStore, min: number, limit: number) => {
	const idList: string[] = []
	for (let id = min; id < limit; id++) {
		idList.push(id.toString())
	}

	return get('pre-key', idList)
}

const { _generatePreKeyBatch: makeBatch, __wasmSimdActive: wasmSimdActive } = core as typeof core & {
	_generatePreKeyBatch?: (count: number, out?: Uint8Array) => Uint8Array
	__wasmSimdActive?: boolean
}
const SIMD_BATCH_MIN_KEYS = 28
// Keep the first 8 large batches native on Bun so the one-time ~10 ms WASM JIT cost stays <= 2.5% of cumulative CPU.
const SIMD_BATCH_START_AFTER_NATIVE = 8
let nativeLargeBatchesSeen = 0

// On Node, keys share small blocks of memory, as a block of its own for each half takes more than twice the memory.
// Private and public halves are never in the same one.
const KEYS_PER_BLOCK = 128
let batchScratch: Uint8Array | undefined

const fillBatchPreKeys = (
	batch: (count: number, out?: Uint8Array) => Uint8Array,
	out: { [id: number]: KeyPair },
	startId: number,
	count: number
) => {
	const needed = count * 64
	let scratch: Uint8Array | undefined
	if (batch.length >= 2) {
		if (batchScratch?.byteLength !== needed) {
			batchScratch = new Uint8Array(needed)
		}

		scratch = batchScratch
	}

	let bytes: Uint8Array | undefined
	try {
		bytes = scratch ? batch(count, scratch) : batch(count)
		if (bytes.byteLength !== needed) {
			throw new Error('Unexpected pre-key batch size')
		}

		// On Bun, shared blocks take more memory than separate ones
		if (process.versions.bun) {
			for (let i = 0; i < count; i++) {
				const from = i * 64
				const pair = { private: Buffer.allocUnsafeSlow(32), public: Buffer.allocUnsafeSlow(32) }
				pair.private.set(bytes.subarray(from, from + 32))
				pair.public.set(bytes.subarray(from + 32, from + 64))
				out[startId + i] = pair
			}

			return
		}

		for (let first = 0; first < count; first += KEYS_PER_BLOCK) {
			const size = Math.min(KEYS_PER_BLOCK, count - first)
			const privates = Buffer.allocUnsafeSlow(size * 32)
			const publics = Buffer.allocUnsafeSlow(size * 32)
			for (let i = 0; i < size; i++) {
				const from = (first + i) * 64
				const at = i * 32
				const pair = { private: privates.subarray(at, at + 32), public: publics.subarray(at, at + 32) }
				pair.private.set(bytes.subarray(from, from + 32))
				pair.public.set(bytes.subarray(from + 32, from + 64))
				out[startId + first + i] = pair
			}
		}
	} finally {
		bytes?.fill(0)
		if (scratch !== bytes) scratch?.fill(0)
	}
}

/**
 * Works out which pre-keys to upload and makes the missing ones. Doesn't save them.
 *
 * @param creds - your credentials
 * @param range - how many keys you need
 * @returns the new keys, the last ID, and the first ID and number of keys to upload
 */
export const generateOrGetPreKeys = (creds: AuthenticationCreds, range: number) => {
	const avaliable = creds.nextPreKeyId - creds.firstUnuploadedPreKeyId
	const remaining = range - avaliable
	const lastPreKeyId = creds.nextPreKeyId + remaining - 1
	const newPreKeys: { [id: number]: KeyPair } = {}
	if (remaining > 0) {
		// Use the SIMD batch when available; on runtimes with native X25519 keygen,
		// require active WASM SIMD, at least 28 keys, and 8 prior native large batches.
		const canBatch =
			typeof makeBatch === 'function' &&
			(hasNativeX25519KeyPair ? wasmSimdActive === true && remaining >= SIMD_BATCH_MIN_KEYS : remaining >= 2)
		const useBatch = canBatch && (!hasNativeX25519KeyPair || nativeLargeBatchesSeen >= SIMD_BATCH_START_AFTER_NATIVE)
		if (canBatch && hasNativeX25519KeyPair && !useBatch) {
			nativeLargeBatchesSeen++
		}

		if (useBatch) {
			try {
				fillBatchPreKeys(makeBatch, newPreKeys, creds.nextPreKeyId, remaining)
			} catch (err) {
				for (const pair of Object.values(newPreKeys)) pair.private.fill(0)
				throw err
			}
		} else {
			for (let id = creds.nextPreKeyId; id <= lastPreKeyId; id++) {
				newPreKeys[id] = Curve.generateKeyPair()
			}
		}
	}

	return {
		newPreKeys,
		lastPreKeyId,
		preKeysRange: [creds.firstUnuploadedPreKeyId, range] as const
	}
}

/**
 * Builds the node of a signed pre-key.
 *
 * @param key - the key
 * @returns the node
 */
export const xmppSignedPreKey = (key: SignedKeyPair): BinaryNode => ({
	tag: 'skey',
	attrs: {},
	content: [
		{ tag: 'id', attrs: {}, content: encodeBigEndian(key.keyId, 3) },
		{ tag: 'value', attrs: {}, content: key.keyPair.public },
		{ tag: 'signature', attrs: {}, content: key.signature }
	]
})

/**
 * Builds the node of a pre-key.
 *
 * @param pair - the key
 * @param id - its ID
 * @returns the node
 */
export const xmppPreKey = (pair: KeyPair, id: number): BinaryNode => ({
	tag: 'key',
	attrs: {},
	content: [
		{ tag: 'id', attrs: {}, content: encodeBigEndian(id, 3) },
		{ tag: 'value', attrs: {}, content: pair.public }
	]
})

const isValidUInt = (n: number | undefined): n is number => typeof n === 'number' && Number.isInteger(n)

/**
 * Throws if the keys of a device can't be used. Checked here, so that the error counts for this device only and the
 * others are still set up.
 */
const assertCompleteBundle = ({ jid, session }: Parameters<SignalRepositoryWithLIDStore['injectE2ESession']>[0]) => {
	const { user, device, server } = jidDecode(jid) ?? {}
	const isHosted = server === 'hosted' || server === 'hosted.lid'
	if (!user || !server || Number.isNaN(device) || (device === WADeviceId.COEXISTENCE && !isHosted)) {
		throw new SignalError('INVALID_BUNDLE', 'the keys are for a malformed JID')
	}

	const { registrationId, signedPreKey, preKey } = session as Partial<typeof session>
	if (
		!isValidUInt(registrationId) ||
		!isValidUInt(signedPreKey?.keyId) ||
		!signedPreKey?.signature ||
		(preKey && !isValidUInt(preKey.keyId))
	) {
		throw new SignalError('INVALID_BUNDLE', 'the keys are incomplete')
	}
}

/**
 * Reads the keys that a device puts in a retry receipt, to start a new session with it.
 *
 * @param receipt - the receipt
 * @returns the keys, or `null` if there are none or they are invalid
 */
export const extractE2ESessionFromRetryReceipt = (receipt: BinaryNode) => {
	const keysNode = getBinaryNodeChild(receipt, 'keys')
	if (!keysNode) return null

	const typeBuf = getBinaryNodeChildBuffer(keysNode, 'type')
	if (typeBuf?.length !== 1 || typeBuf[0] !== KEY_BUNDLE_TYPE[0]) return null

	const identity = getBinaryNodeChildBuffer(keysNode, 'identity')
	const skey = getBinaryNodeChild(keysNode, 'skey')
	if (identity?.length !== 32 || !skey) return null

	const registrationId = getBinaryNodeChildUInt(receipt, 'registration', 4)
	if (!isValidUInt(registrationId)) return null

	const signedPubKey = getBinaryNodeChildBuffer(skey, 'value')
	const signedSig = getBinaryNodeChildBuffer(skey, 'signature')
	const signedKeyId = getBinaryNodeChildUInt(skey, 'id', 3)
	if (signedPubKey?.length !== 32 || !signedSig || !isValidUInt(signedKeyId)) {
		return null
	}

	const preKeyNode = getBinaryNodeChild(keysNode, 'key')
	let preKey: { keyId: number; publicKey: Uint8Array } | undefined
	if (preKeyNode) {
		const preKeyPub = getBinaryNodeChildBuffer(preKeyNode, 'value')
		const preKeyId = getBinaryNodeChildUInt(preKeyNode, 'id', 3)
		if (preKeyPub?.length !== 32 || !isValidUInt(preKeyId)) {
			return null
		}

		preKey = { keyId: preKeyId, publicKey: generateSignalPubKey(preKeyPub) }
	}

	return {
		registrationId,
		identityKey: generateSignalPubKey(identity),
		signedPreKey: {
			keyId: signedKeyId,
			publicKey: generateSignalPubKey(signedPubKey),
			signature: signedSig
		},
		preKey
	}
}

/**
 * Reads the keys WhatsApp sent for some devices, and starts a session with each.
 *
 * @param node - WhatsApp's answer
 * @param repository - the Signal repository, `sock.signalRepository`
 * @param onlyIfMissing - keeps a working session with the same identity key that was set up since the keys were asked for
 * @param withoutKeys - only for internal use. Devices to look out for: those that got usable keys are removed, and all
 * of them when a session can't be saved, as asking for the keys again wouldn't help
 * @throws the first error of a device, after the other devices are done. If a session can't be saved, the rest is
 * skipped and the error of the store is thrown
 */
export const parseAndInjectE2ESessions = async (
	node: BinaryNode,
	repository: SignalRepositoryWithLIDStore,
	onlyIfMissing?: boolean,
	withoutKeys?: Set<string>
) => {
	try {
		await injectBundles(node, repository, onlyIfMissing, withoutKeys)
	} finally {
		endKeyRequest(node)
	}
}

const injectBundles = async (
	answer: BinaryNode,
	repository: SignalRepositoryWithLIDStore,
	onlyIfMissing?: boolean,
	withoutKeys?: Set<string>
) => {
	const request = keyRequests.get(answer)
	const extractKey = (key: BinaryNode) =>
		key
			? {
					keyId: getBinaryNodeChildUInt(key, 'id', 3)!,
					publicKey: generateSignalPubKey(getBinaryNodeChildBuffer(key, 'value')!),
					signature: getBinaryNodeChildBuffer(key, 'signature')!
				}
			: undefined
	// a <user> can carry its own <error> (e.g. a removed companion device). As WAWebFetchPrekeysJob and
	// WAWebManageE2ESessionsJob do, the other users' bundles are still injected before the first error is thrown.
	// The same goes for a bundle that can't be used (WAWebProcessKeyBundle)
	const nodes: BinaryNode[] = []
	let firstError: unknown
	for (const user of getBinaryNodeChildren(getBinaryNodeChild(answer, 'list'), 'user')) {
		try {
			assertNodeErrorFree(user)
			nodes.push(user)
		} catch (err) {
			firstError ??= err
		}
	}

	// Most of the work in repository.injectE2ESession is CPU intensive, not IO
	// So Promise.all doesn't really help here,
	// but blocks even loop if we're using it inside keys.transaction, and it makes it "sync" actually
	// This way we chunk it in smaller parts and between those parts we can yield to the event loop
	// It's rare case when you need to E2E sessions for so many users, but it's possible
	const chunkSize = 100
	const chunks = chunk(nodes, chunkSize)

	for (const nodesChunk of chunks) {
		for (const node of nodesChunk) {
			let bundle: Parameters<typeof repository.injectE2ESession>[0]
			try {
				bundle = {
					jid: node.attrs.jid!,
					onlyIfMissing,
					session: {
						registrationId: getBinaryNodeChildUInt(node, 'registration', 4)!,
						identityKey: generateSignalPubKey(getBinaryNodeChildBuffer(node, 'identity')!),
						signedPreKey: extractKey(getBinaryNodeChild(node, 'skey')!)!,
						preKey: extractKey(getBinaryNodeChild(node, 'key')!)!
					}
				}
				assertCompleteBundle(bundle)
			} catch (err) {
				firstError ??= err
				continue
			}

			if (request) keyRequests.set(bundle, request)
			try {
				await repository.injectE2ESession(bundle)
				withoutKeys?.delete(bundle.jid)
			} catch (err) {
				// Keys that can't be used are a SignalError. Anything else is the store, which already retried for a while
				// and would do so again for each device
				if (!isSignalError(err)) {
					withoutKeys?.clear()
					throw err
				}

				firstError ??= err
			}
		}
	}

	if (firstError) {
		throw firstError
	}
}

/**
 * Lists the devices in the result of a device query, except your own.
 *
 * @param result - the users in the result
 * @param myJid - your own JID, with your device
 * @param myLid - your own LID
 * @param excludeZeroDevices - leave out phones
 * @returns the devices
 */
export const extractDeviceJids = (
	result: USyncQueryResultList[],
	myJid: string,
	myLid: string,
	excludeZeroDevices: boolean
) => {
	const { user: myUser, device: myDevice = 0 } = jidDecode(myJid)!
	const myLidUser = jidDecode(myLid)?.user ?? myLid

	const extracted: FullJid[] = []

	for (const userResult of result) {
		const { devices, id } = userResult as { devices: ParsedDeviceInfo; id: string }
		const decoded = jidDecode(id)!,
			{ user, server } = decoded
		const { domainType: userDomainType } = decoded
		// A phone number and another account's LID can have the same digits.
		const lidDomain = userDomainType === WAJIDDomains.LID || userDomainType === WAJIDDomains.HOSTED_LID
		const ownUser = lidDomain ? myLidUser : myUser
		const deviceList = devices?.deviceList as DeviceListData[]
		if (!Array.isArray(deviceList)) continue
		for (const { id: device, keyIndex, isHosted } of deviceList) {
			if (
				(!excludeZeroDevices || device !== WADeviceId.PRIMARY) && // if zero devices are not-excluded, or device is non zero
				(ownUser !== user || myDevice !== device) &&
				(device === WADeviceId.PRIMARY || !!keyIndex) // ensure that "key-index" is specified for "non-zero" devices, produces a bad req otherwise
			) {
				// Per device on purpose: one shared variable let a hosted device
				// leave the domain rewritten for every device listed after it.
				let domainType = userDomainType
				// Device 99 must always be on the hosted domain. An already-hosted
				// LID stays on the LID side: mapping it to plain HOSTED would move
				// the JID into the PN namespace and address the wrong session.
				if (isHosted || device === WADeviceId.COEXISTENCE) {
					const isLidSide = domainType === WAJIDDomains.LID || domainType === WAJIDDomains.HOSTED_LID
					domainType = isLidSide ? WAJIDDomains.HOSTED_LID : WAJIDDomains.HOSTED
				}

				extracted.push({
					user,
					device,
					domainType,
					server: getServerFromDomainType(server, domainType)
				})
			}
		}
	}

	return extracted
}

/**
 * The ID after all pre-keys that the store has from `nextId` on. It reads a whole batch at a time, as one by one would take
 * seconds. Numbers between them were used up, so they don't get another key.
 */
const skipSavedPreKeys = async (keys: SignalKeyStore, nextId: number) => {
	for (;;) {
		const saved = await getPreKeys(keys, nextId, nextId + INITIAL_PREKEY_COUNT)
		const ids = Object.keys(saved).filter(id => saved[id])
		if (!ids.length) return nextId
		nextId = Math.max(...ids.map(Number)) + 1
	}
}

/**
 * Gets pre-keys to upload, and makes and saves the missing ones. Never replaces a saved key: another process that
 * shares the store may have made it, and a session that was started with it needs its private half.
 *
 * @param state - your credentials and keys
 * @param count - how many you need
 * @returns the keys by ID, and the change to save in the credentials
 */
export const getNextPreKeys = async (
	{ creds, keys }: AuthenticationState,
	count: number
): Promise<{ update: Partial<AuthenticationCreds>; preKeys: { [id: string]: KeyPair } }> => {
	const { newPreKeys, lastPreKeyId, preKeysRange } = generateOrGetPreKeys(creds, count)
	const stored = await getPreKeys(keys, preKeysRange[0], preKeysRange[0] + preKeysRange[1])

	let hasStored = false
	for (const id in stored) {
		if (stored[id]) {
			hasStored = true
			break
		}
	}

	const taken = hasStored ? Object.keys(newPreKeys).filter(id => stored[id]) : []
	let isKeyMissing = false
	for (let id = creds.firstUnuploadedPreKeyId; id < Math.min(creds.nextPreKeyId, preKeysRange[0] + count); id++) {
		if (!stored[id]) isKeyMissing = true
	}

	if (taken.length || isKeyMissing) {
		// If some are taken, these credentials are older than the store, so continue after the keys it has.
		// If one is missing, its save failed, or it was sent and used and the confirmation of the upload got lost. That
		// looks the same here, and an ID that was sent must not get another key. So all of these IDs are left behind.
		const nextPreKeyId = taken.length
			? await skipSavedPreKeys(keys, Math.max(...taken.map(Number)) + 1)
			: creds.nextPreKeyId
		return getNextPreKeys({ creds: { ...creds, nextPreKeyId, firstUnuploadedPreKeyId: nextPreKeyId }, keys }, count)
	}

	const update: Partial<AuthenticationCreds> = {
		nextPreKeyId: Math.max(lastPreKeyId + 1, creds.nextPreKeyId),
		firstUnuploadedPreKeyId: Math.max(creds.firstUnuploadedPreKeyId, lastPreKeyId + 1)
	}

	await keys.set({ 'pre-key': newPreKeys })

	return { update, preKeys: { ...stored, ...newPreKeys } }
}

const buildPreKeyList = (preKeys: { [id: string]: KeyPair }, keyIds: string[]): BinaryNode[] => {
	const count = keyIds.length
	const idBuf = Buffer.allocUnsafe(count * 3)
	const list = new Array<BinaryNode>(count)
	for (let i = 0; i < count; i++) {
		const id = Number(keyIds[i])
		const off = i * 3
		idBuf[off] = (id >>> 16) & 0xff
		idBuf[off + 1] = (id >>> 8) & 0xff
		idBuf[off + 2] = id & 0xff
		list[i] = {
			tag: 'key',
			attrs: {},
			content: [
				{ tag: 'id', attrs: {}, content: idBuf.subarray(off, off + 3) },
				{ tag: 'value', attrs: {}, content: preKeys[id]!.public }
			]
		}
	}

	return list
}

/**
 * Builds the stanza that uploads pre-keys.
 *
 * Apply `allocUpdate` to the credentials before you send it, so no ID is used twice. Apply `commitUpdate` only
 * after WhatsApp confirms the upload, or keys that failed to upload are never sent again.
 *
 * @param state - your credentials and keys
 * @param count - how many keys to upload
 * @returns the stanza, and the two changes for the credentials
 */
export const getNextPreKeysNode = async (state: AuthenticationState, count: number) => {
	const { creds } = state
	const { update, preKeys } = await getNextPreKeys(state, count)

	// new keys on the server have to be compared with the saved ones again
	const allocUpdate: Partial<AuthenticationCreds> = { nextPreKeyId: update.nextPreKeyId, lastPreKeyMatch: undefined }
	// when IDs were skipped, an upload that fails must not go back to them: another process has those keys
	const keyIds = Object.keys(preKeys)
	const firstPreKeyId = Number(keyIds[0])
	if (firstPreKeyId > creds.firstUnuploadedPreKeyId) allocUpdate.firstUnuploadedPreKeyId = firstPreKeyId
	const commitUpdate: Partial<AuthenticationCreds> = { firstUnuploadedPreKeyId: update.firstUnuploadedPreKeyId }

	const node: BinaryNode = {
		tag: 'iq',
		attrs: {
			xmlns: 'encrypt',
			type: 'set',
			to: S_WHATSAPP_NET
		},
		content: [
			{ tag: 'registration', attrs: {}, content: encodeBigEndian(creds.registrationId) },
			{ tag: 'type', attrs: {}, content: KEY_BUNDLE_TYPE },
			{ tag: 'identity', attrs: {}, content: creds.signedIdentityKey.public },
			{ tag: 'list', attrs: {}, content: buildPreKeyList(preKeys, keyIds) },
			xmppSignedPreKey(creds.signedPreKey)
		]
	}

	const result = { allocUpdate, commitUpdate, node } as {
		allocUpdate: Partial<AuthenticationCreds>
		commitUpdate: Partial<AuthenticationCreds>
		node: BinaryNode
		/**
		 * @deprecated Both halves merged, as returned before 7.1.0. Committing it
		 * before the server confirms the upload can orphan the generated keys;
		 * apply `allocUpdate` now and `commitUpdate` after the upload succeeds.
		 */
		readonly update: Partial<AuthenticationCreds>
	}
	Object.defineProperty(result, 'update', {
		enumerable: false,
		get() {
			if (!warnedPreKeysNodeUpdate) {
				warnedPreKeysNodeUpdate = true
				process.emitWarning(
					'getNextPreKeysNode(...).update is deprecated. Apply allocUpdate before uploading and commitUpdate after the server confirms the upload.',
					{ type: 'DeprecationWarning', code: 'BAILEYS_PREKEYS_NODE_UPDATE' }
				)
			}

			return { ...allocUpdate, ...commitUpdate }
		}
	})
	return result
}

let warnedPreKeysNodeUpdate = false
