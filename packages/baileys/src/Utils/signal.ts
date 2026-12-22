import { KEY_BUNDLE_TYPE } from '../Defaults'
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
	WAJIDDomains
} from '../WABinary'
import type { DeviceListData, ParsedDeviceInfo, USyncQueryResultList } from '../WAUSync'
import { Curve, generateSignalPubKey } from './crypto'
import { encodeBigEndian } from './generics'

function chunk<T>(array: T[], size: number): T[][] {
	const chunks: T[][] = []
	for (let i = 0; i < array.length; i += size) {
		chunks.push(array.slice(i, i + size))
	}

	return chunks
}

export const createSignalIdentity = (wid: string, accountSignatureKey: Uint8Array): SignalIdentity => {
	return {
		identifier: { name: wid, deviceId: 0 },
		identifierKey: generateSignalPubKey(accountSignatureKey)
	}
}

export const getPreKeys = async ({ get }: SignalKeyStore, min: number, limit: number) => {
	const idList: string[] = []
	for (let id = min; id < limit; id++) {
		idList.push(id.toString())
	}

	return get('pre-key', idList)
}

export const generateOrGetPreKeys = (creds: AuthenticationCreds, range: number) => {
	const avaliable = creds.nextPreKeyId - creds.firstUnuploadedPreKeyId
	const remaining = range - avaliable
	const lastPreKeyId = creds.nextPreKeyId + remaining - 1
	const newPreKeys: { [id: number]: KeyPair } = {}
	if (remaining > 0) {
		for (let i = creds.nextPreKeyId; i <= lastPreKeyId; i++) {
			newPreKeys[i] = Curve.generateKeyPair()
		}
	}

	return {
		newPreKeys,
		lastPreKeyId,
		preKeysRange: [creds.firstUnuploadedPreKeyId, range] as const
	}
}

export const xmppSignedPreKey = (key: SignedKeyPair): BinaryNode => ({
	tag: 'skey',
	attrs: {},
	content: [
		{ tag: 'id', attrs: {}, content: encodeBigEndian(key.keyId, 3) },
		{ tag: 'value', attrs: {}, content: key.keyPair.public },
		{ tag: 'signature', attrs: {}, content: key.signature }
	]
})

export const xmppPreKey = (pair: KeyPair, id: number): BinaryNode => ({
	tag: 'key',
	attrs: {},
	content: [
		{ tag: 'id', attrs: {}, content: encodeBigEndian(id, 3) },
		{ tag: 'value', attrs: {}, content: pair.public }
	]
})

const isValidUInt = (n: number | undefined): n is number => typeof n === 'number' && Number.isInteger(n)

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

export const parseAndInjectE2ESessions = async (node: BinaryNode, repository: SignalRepositoryWithLIDStore) => {
	const extractKey = (key: BinaryNode) =>
		key
			? {
					keyId: getBinaryNodeChildUInt(key, 'id', 3)!,
					publicKey: generateSignalPubKey(getBinaryNodeChildBuffer(key, 'value')!),
					signature: getBinaryNodeChildBuffer(key, 'signature')!
				}
			: undefined
	// a <user> can carry its own <error> (e.g. a removed companion device). As WAWebFetchPrekeysJob and
	// WAWebManageE2ESessionsJob do, the other users' bundles are still injected before the first error is thrown
	const nodes: BinaryNode[] = []
	let firstError: unknown
	for (const user of getBinaryNodeChildren(getBinaryNodeChild(node, 'list'), 'user')) {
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
			const signedKey = getBinaryNodeChild(node, 'skey')!
			const key = getBinaryNodeChild(node, 'key')!
			const identity = getBinaryNodeChildBuffer(node, 'identity')!
			const jid = node.attrs.jid!

			const registrationId = getBinaryNodeChildUInt(node, 'registration', 4)

			await repository.injectE2ESession({
				jid,
				session: {
					registrationId: registrationId!,
					identityKey: generateSignalPubKey(identity),
					signedPreKey: extractKey(signedKey)!,
					preKey: extractKey(key)!
				}
			})
		}
	}

	if (firstError) {
		throw firstError
	}
}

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
				(!excludeZeroDevices || device !== 0) && // if zero devices are not-excluded, or device is non zero
				(ownUser !== user || myDevice !== device) &&
				(device === 0 || !!keyIndex) // ensure that "key-index" is specified for "non-zero" devices, produces a bad req otherwise
			) {
				// Per device on purpose: one shared variable let a hosted device
				// leave the domain rewritten for every device listed after it.
				let domainType = userDomainType
				// Device 99 must always be on the hosted domain. An already-hosted
				// LID stays on the LID side: mapping it to plain HOSTED would move
				// the JID into the PN namespace and address the wrong session.
				if (isHosted || device === 99) {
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
 * get the next N keys for upload or processing
 * @param count number of pre-keys to get or generate
 */
export const getNextPreKeys = async ({ creds, keys }: AuthenticationState, count: number) => {
	const { newPreKeys, lastPreKeyId, preKeysRange } = generateOrGetPreKeys(creds, count)

	const update: Partial<AuthenticationCreds> = {
		nextPreKeyId: Math.max(lastPreKeyId + 1, creds.nextPreKeyId),
		firstUnuploadedPreKeyId: Math.max(creds.firstUnuploadedPreKeyId, lastPreKeyId + 1)
	}

	await keys.set({ 'pre-key': newPreKeys })

	const preKeys = await getPreKeys(keys, preKeysRange[0], preKeysRange[0] + preKeysRange[1])

	return { update, preKeys }
}

/**
 * Build the IQ node for a pre-key upload and split the creds update into
 * two halves: an "allocation" update that's safe to commit immediately
 * (advances `nextPreKeyId` so a parallel generation never reuses the
 * same id range), and a "commit" update that should only be committed
 * AFTER the server confirms the upload (advances `firstUnuploadedPreKeyId`
 * — applying it before the server actually has the keys means a later
 * upload-failure would leave generated-but-never-uploaded keys orphaned
 * in the local store, since subsequent upload calls would skip past them).
 *
 * Stage 10 (M2 closure): the previous single `update` collapsed both
 * fields and was emitted before the upload completed, so a permanent
 * upload failure permanently lost the generated keys.
 */
export const getNextPreKeysNode = async (state: AuthenticationState, count: number) => {
	const { creds } = state
	const { update, preKeys } = await getNextPreKeys(state, count)

	const allocUpdate: Partial<AuthenticationCreds> = { nextPreKeyId: update.nextPreKeyId }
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
			{ tag: 'list', attrs: {}, content: Object.keys(preKeys).map(k => xmppPreKey(preKeys[+k]!, +k)) },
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
