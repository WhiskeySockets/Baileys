import { Boom } from '@hapi/boom'
import { createHash } from 'crypto'
import { INITIAL_PREKEY_COUNT } from '../Defaults'
import type { AuthenticationCreds, BaileysEventEmitter, SignalKeyStore } from '../Types'
import { type BinaryNode, getBinaryNodeChild, getBinaryNodeChildren, S_WHATSAPP_NET } from '../WABinary'
import { unixTimestampSeconds } from './generics'
import type { ILogger } from './logger'

/** how long to wait before uploading keys for another mismatch, so a login loop cannot flood the server */
const REPAIR_COOLDOWN_SECONDS = 6 * 60 * 60
/** a longer hash also covers post-quantum keys, which Baileys doesn't have */
const LEGACY_HASH_BYTES = 20

type PreKeyDigestResult = 'ok' | 'unsupported' | 'registration' | 'identity' | 'signed-pre-key' | 'pre-key' | 'hash'

const readBytes = (node: BinaryNode | undefined, tag: string, length?: number): Uint8Array => {
	const content = getBinaryNodeChild(node, tag)?.content
	if (!(content instanceof Uint8Array) || (length !== undefined && content.length !== length)) {
		throw new Boom(`malformed <${tag}> in the pre-key digest`, { statusCode: 502 })
	}

	return content
}

const readUint = (bytes: Uint8Array) => bytes.reduce((value, byte) => value * 256 + byte, 0)

/** reads what the server holds for this device (WAWebDigestKeyJob) */
const parsePreKeyDigest = (digest: BinaryNode) => {
	const signedPreKey = getBinaryNodeChild(digest, 'skey')
	return {
		registrationId: readUint(readBytes(digest, 'registration', 4)),
		identity: readBytes(digest, 'identity', 32),
		signedPreKeyId: readUint(readBytes(signedPreKey, 'id', 3)),
		preKeyIds: getBinaryNodeChildren(getBinaryNodeChild(digest, 'list'), 'id').map(({ content }) => {
			if (!(content instanceof Uint8Array) || content.length !== 3) {
				throw new Boom('malformed <id> in the pre-key digest', { statusCode: 502 })
			}

			return readUint(content)
		}),
		hash: Buffer.from(readBytes(digest, 'hash'))
	}
}

type PreKeyDigestDeps = {
	creds: AuthenticationCreds
	keys: Pick<SignalKeyStore, 'get'>
	ev: Pick<BaileysEventEmitter, 'emit'>
	logger: ILogger
	query: (node: BinaryNode) => Promise<BinaryNode>
	uploadPreKeys: (count: number) => Promise<void>
}

/**
 * Makes the check of the keys the server holds for this device. Other devices start sessions with those keys, so
 * when they aren't the local ones, messages to this device cannot be decrypted.
 */
export const makePreKeyDigestCheck = ({ creds, keys, ev, logger, query, uploadPreKeys }: PreKeyDigestDeps) => {
	/** the last hash that matched; while the server keeps it, the listed keys need no reading */
	let matchedHash: Buffer | undefined

	const compare = async (node: BinaryNode): Promise<PreKeyDigestResult> => {
		const digest = parsePreKeyDigest(node)
		const { signedIdentityKey, signedPreKey, registrationId } = creds
		if (digest.registrationId !== registrationId) return 'registration'
		if (!Buffer.from(signedIdentityKey.public).equals(digest.identity)) return 'identity'
		if (digest.signedPreKeyId !== signedPreKey.keyId) return 'signed-pre-key'
		if (digest.hash.length !== LEGACY_HASH_BYTES) return 'unsupported'
		if (matchedHash?.equals(digest.hash)) return 'ok'

		const stored = await keys.get('pre-key', digest.preKeyIds.map(String))
		const publicKeys = new Map<number, Uint8Array>()
		for (const id of digest.preKeyIds) {
			const key = stored[id]
			if (!key) return 'pre-key'
			publicKeys.set(id, key.public)
		}

		// WAWebDigestKeyJob hashes the keys by ID, WARequestPreKeyDigestProtocol in the order of the list
		const orders = [[...digest.preKeyIds].sort((a, b) => a - b), digest.preKeyIds]
		const matches = orders.some(ids => {
			const hash = createHash('sha1')
				.update(signedIdentityKey.public)
				.update(signedPreKey.keyPair.public)
				.update(signedPreKey.signature)
			for (const id of ids) hash.update(publicKeys.get(id)!)
			return hash.digest().equals(digest.hash)
		})
		if (!matches) return 'hash'

		matchedHash = digest.hash
		return 'ok'
	}

	/** uploads new keys, unless that happened a short while ago; the time is saved, so a restart changes nothing */
	const repair = async (reason: string) => {
		const now = unixTimestampSeconds()
		const elapsed = now - (creds.lastPreKeyRepairTimestamp ?? 0)
		if (elapsed >= 0 && elapsed < REPAIR_COOLDOWN_SECONDS) {
			logger.warn({ reason, elapsed }, 'keys on the server do not match again, waiting before the next upload')
			return
		}

		logger.warn({ reason }, 'keys on the server do not match, uploading new ones')
		// saved first: an upload that fails or never ends counts too
		ev.emit('creds.update', { lastPreKeyRepairTimestamp: now })
		await uploadPreKeys(INITIAL_PREKEY_COUNT)
	}

	return async (): Promise<void> => {
		const reply = await query({
			tag: 'iq',
			attrs: { to: S_WHATSAPP_NET, type: 'get', xmlns: 'encrypt' },
			content: [{ tag: 'digest', attrs: {} }]
		}).catch(async err => {
			// the server has no record of this device; other errors say nothing about the keys
			if (err instanceof Boom && err.data === 404) await repair('not-found')
			throw err
		})

		const digest = getBinaryNodeChild(reply, 'digest')
		if (!digest) {
			await repair('missing')
			throw new Error('encrypt/get digest returned no digest node')
		}

		const result = await compare(digest)
		if (result === 'ok' || result === 'unsupported') {
			logger.debug({ result }, 'checked the keys on the server')
			return
		}

		await repair(result)
	}
}
