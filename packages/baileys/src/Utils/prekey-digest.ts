import { Boom } from '@hapi/boom'
import { createHash, randomInt } from 'crypto'
import { MIN_PREKEY_COUNT } from '../Defaults'
import type { AuthenticationCreds, SignalKeyStore } from '../Types'
import { type BinaryNode, getBinaryNodeChild, getBinaryNodeChildren, S_WHATSAPP_NET } from '../WABinary'
import { unixTimestampSeconds } from './generics'
import type { ILogger } from './logger'

/** how long to wait before uploading keys for another mismatch, so a login loop cannot flood the server */
const REPAIR_COOLDOWN_SECONDS = 6 * 60 * 60
const LEGACY_HASH_BYTES = 20
/** this hash also covers post-quantum keys, which Baileys doesn't have */
const POST_QUANTUM_HASH_BYTES = 32
/** half of the 24-bit IDs, so there are always enough left after a jump */
const MAX_REPAIR_PREKEY_ID = 2 ** 23

/** the pause after an upload without a confirmation: about the longest one of WAWebUploadPreKeysJob */
export const MIN_PREKEY_UPLOAD_PAUSE_SECONDS = 10 * 60
/** each of these uploads leaves a batch in the store, so the pause grows while none is confirmed */
const MAX_PREKEY_UPLOAD_PAUSE_SECONDS = 2 * 60 * 60

/** how many seconds the next upload should still wait, because the last one got no confirmation */
export const getPreKeyUploadWait = ({ pendingPreKeyUpload }: Pick<AuthenticationCreds, 'pendingPreKeyUpload'>) => {
	const { sentAt, since = sentAt } = pendingPreKeyUpload || {}
	if (!sentAt || !since) return 0

	const grown = Math.max(Math.floor((sentAt - since) / 2), MIN_PREKEY_UPLOAD_PAUSE_SECONDS)
	const pause = Math.min(grown, MAX_PREKEY_UPLOAD_PAUSE_SECONDS)
	const wait = sentAt + pause - unixTimestampSeconds()
	// it is longer than the pause if the clock was set back after the upload
	return wait > 0 && wait <= pause ? wait : 0
}

type PreKeyDigestResult = 'ok' | 'unsupported' | 'registration' | 'identity' | 'signed-pre-key' | 'pre-key' | 'hash'

const malformed = (tag: string) => new Boom(`malformed <${tag}> in the pre-key digest`, { statusCode: 502 })

const readBytes = (node: BinaryNode | undefined, tag: string, ...lengths: number[]): Uint8Array => {
	const content = getBinaryNodeChild(node, tag)?.content
	if (!(content instanceof Uint8Array) || !lengths.includes(content.length)) throw malformed(tag)

	return content
}

const readUint = (bytes: Uint8Array) => bytes.reduce((value, byte) => value * 256 + byte, 0)

/**
 * Reads what the server holds for this device, and throws unless the reply is complete, so a broken reply never
 * causes an upload (WASmaxPreKeysFetchDigestRPC, WAWebDigestKeyJob).
 */
const parsePreKeyDigest = (reply: BinaryNode) => {
	const digest = getBinaryNodeChild(reply, 'digest')
	const signedPreKey = getBinaryNodeChild(digest, 'skey')
	const list = getBinaryNodeChild(digest, 'list')
	if (!digest) throw new Boom('encrypt/get digest returned no digest node', { statusCode: 502 })
	// an empty list has no content
	if (!list || (list.content !== undefined && !Array.isArray(list.content))) throw malformed('list')
	readBytes(signedPreKey, 'value', 32)
	readBytes(signedPreKey, 'signature', 64)
	return {
		registrationId: readUint(readBytes(digest, 'registration', 4)),
		identity: readBytes(digest, 'identity', 32),
		signedPreKeyId: readUint(readBytes(signedPreKey, 'id', 3)),
		preKeyIds: getBinaryNodeChildren(list, 'id').map(({ content }) => {
			if (!(content instanceof Uint8Array) || content.length !== 3) throw malformed('id')

			return readUint(content)
		}),
		hash: Buffer.from(readBytes(digest, 'hash', LEGACY_HASH_BYTES, POST_QUANTUM_HASH_BYTES))
	}
}

type PreKeyDigestDeps = {
	creds: AuthenticationCreds
	keys: Pick<SignalKeyStore, 'get'>
	logger: ILogger
	query: (node: BinaryNode) => Promise<BinaryNode>
	/** uploads new keys, unless they aren't needed any more when its turn comes */
	repairPreKeys: (isStillNeeded: () => boolean) => Promise<void>
	/** uploads more keys, when the server has few of them left */
	refillPreKeys: () => Promise<void>
	/** a number that differs for each connection, or `undefined` while there is none */
	getConnection: () => number | undefined
}

/**
 * The IDs a repair starts at. Another process with the same keys may repair at this moment, and the store cannot
 * reserve IDs for one of them. So it continues at a random higher ID, where the two don't write over each other's keys.
 * A whole batch that never arrived is sent again instead, so repairs that fail don't fill the store.
 */
export const reserveRepairPreKeyIds = (
	{ nextPreKeyId, firstUnuploadedPreKeyId }: AuthenticationCreds,
	count: number,
	random: (min: number, max: number) => number = randomInt
): Partial<AuthenticationCreds> => {
	if (nextPreKeyId - firstUnuploadedPreKeyId >= count) return {}
	const firstId = nextPreKeyId < MAX_REPAIR_PREKEY_ID ? random(nextPreKeyId, MAX_REPAIR_PREKEY_ID) : nextPreKeyId
	return { nextPreKeyId: firstId, firstUnuploadedPreKeyId: firstId }
}

/**
 * Makes the check of the keys the server holds for this device. Other devices start sessions with those keys, so
 * when they aren't the local ones, messages to this device cannot be decrypted.
 */
export const makePreKeyDigestCheck = ({
	creds,
	keys,
	logger,
	query,
	repairPreKeys,
	refillPreKeys,
	getConnection
}: PreKeyDigestDeps) => {
	/** `not-found` when the server has no record of this device; other errors say nothing about the keys */
	const compare = async (): Promise<PreKeyDigestResult | 'not-found' | 'few'> => {
		let reply: BinaryNode
		try {
			reply = await query({
				tag: 'iq',
				attrs: { to: S_WHATSAPP_NET, type: 'get', xmlns: 'encrypt' },
				content: [{ tag: 'digest', attrs: {} }]
			})
		} catch (err) {
			if (err instanceof Boom && err.data === 404) return 'not-found'
			throw err
		}

		const digest = parsePreKeyDigest(reply)
		const { signedIdentityKey, signedPreKey, registrationId } = creds
		const isLow = digest.preKeyIds.length <= MIN_PREKEY_COUNT
		if (digest.hash.length !== LEGACY_HASH_BYTES) return isLow ? 'few' : 'unsupported'
		if (digest.registrationId !== registrationId) return 'registration'
		if (!Buffer.from(signedIdentityKey.public).equals(digest.identity)) return 'identity'
		if (digest.signedPreKeyId !== signedPreKey.keyId) return 'signed-pre-key'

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
		return isLow ? 'few' : 'ok'
	}

	/** the seconds since the last repair, while it is too early for the next one; the time is saved for a restart */
	const cooldown = () => {
		const elapsed = unixTimestampSeconds() - (creds.lastPreKeyRepairTimestamp ?? 0)
		return elapsed >= 0 && elapsed < REPAIR_COOLDOWN_SECONDS ? elapsed : undefined
	}

	const check = async (connection: number | undefined): Promise<void> => {
		const { signedPreKey } = creds
		const isCurrent = () => connection === getConnection() && creds.signedPreKey === signedPreKey
		/** whether there is something to repair, now that `compare` has returned */
		const needsRepair = (result: Awaited<ReturnType<typeof compare>>) => {
			if (result === 'ok' || result === 'unsupported') {
				logger.debug({ result }, 'checked the keys on the server')
				return false
			}

			if (!isCurrent()) {
				logger.debug({ result }, 'the connection or the signed key changed during the check of the keys')
				return false
			}

			const elapsed = cooldown()
			if (elapsed !== undefined) {
				logger.warn({ result, elapsed }, 'keys on the server do not match again, waiting before the next upload')
				return false
			}

			return true
		}

		let result = await compare()
		// Most logins don't ask for the number of keys. This finds out if a request of the server for more was missed, or if
		// the credentials are an old copy that says the server has keys.
		if (result === 'few') {
			logger.info('the server has few keys left, uploading more')
			if (connection === getConnection()) await refillPreKeys()
			return
		}

		if (!needsRepair(result)) return

		if (result !== 'not-found') {
			// a message can use up a listed key before we read it, so only a second difference counts
			result = await compare()
			if (!needsRepair(result)) return
		}

		logger.warn({ result }, 'keys on the server do not match, uploading new ones')
		await repairPreKeys(() => isCurrent() && cooldown() === undefined)
	}

	/** the check that runs now; a connection never waits for the check of an earlier one */
	let running: { connection: number | undefined; promise: Promise<void> } | undefined

	return (): Promise<void> => {
		const connection = getConnection()
		if (running && running.connection === connection) return running.promise

		const promise = check(connection).finally(() => {
			if (running?.promise === promise) running = undefined
		})
		running = { connection, promise }
		return promise
	}
}
