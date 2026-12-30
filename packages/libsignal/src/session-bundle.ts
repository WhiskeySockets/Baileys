/**
 * Signal X3DH outgoing session setup over `node:crypto` with core signature verification.
 *
 * Based on Zapo's `src/signal/session/SessionBuilder.ts`, `src/crypto/curves/X25519.ts`,
 * and `src/crypto/core/primitives.ts` (https://github.com/vinikjkkj/zapo,
 * commit f2eb31a59f47ae4dd4c88a98f8442d5a7bc8c328). Copyright (c) 2026 vinikjkkj, MIT License.
 */
import * as nodeCrypto from 'node:crypto'
import { verifySignature } from 'baileys-core'
import { equalBytes, isUint8Bytes } from './bytes.js'
import type { LegacySessionRecord } from './legacy-session.js'
import type { LegacyEntryJson } from './legacy-session-codec.js'
import {
	calculateRatchet,
	createX25519PrivateKey,
	createX25519PublicKey,
	dhAgreement,
	generateRatchetKeyPair,
	KEY_TYPE,
	normalizeIdentity33,
	toBase64,
	varintSize,
	writeVarint,
	X25519_SPKI_PREFIX,
	type X25519CryptoOps,
	ZERO_SALT_32
} from './session-ratchet.js'
import type { PreKeyBundle } from './session.js'
import type { LocalIdentity, StoredSession } from './store.js'

const WHISPER_TEXT_INFO = Uint8Array.from([87, 104, 105, 115, 112, 101, 114, 84, 101, 120, 116])
const CHAIN_HEADER = Uint8Array.from([0x1a, 36, 0x08, 0])
const identityKeyCache = new WeakMap<Uint8Array, { key: nodeCrypto.KeyObject; digest: Uint8Array }>()

export type BundleCryptoOps = X25519CryptoOps & Pick<typeof nodeCrypto, 'createHash'>
export type BundleDeps = {
	crypto?: BundleCryptoOps
	verifySignature?: typeof verifySignature
	generateBaseKeyPair?: () => {
		pub: Uint8Array
		privateKey: nodeCrypto.KeyObject
	}
	generateRatchetKeyPair?: () => {
		pub: Uint8Array
		priv: Uint8Array
		privateKey: nodeCrypto.KeyObject
	}
}

const isU32 = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 0xffff_ffff
const isKey33 = (v: unknown): v is Uint8Array => isUint8Bytes(v) && v.length === 33 && v[0] === KEY_TYPE

export const hasBundleCrypto = (c: Partial<BundleCryptoOps> = nodeCrypto): boolean =>
	typeof c.createHash === 'function' &&
	typeof c.createPrivateKey === 'function' &&
	typeof c.createPublicKey === 'function' &&
	typeof c.diffieHellman === 'function' &&
	typeof c.generateKeyPairSync === 'function' &&
	typeof c.hkdfSync === 'function'

const getLocalIdentityKey = (priv32: Uint8Array, crypto: BundleCryptoOps): nodeCrypto.KeyObject => {
	const raw = crypto.createHash('sha256').update(priv32).digest()
	const digest = new Uint8Array(32)
	try {
		if (raw.length !== 32) throw new Error('invalid sha256 digest length')
		digest.set(raw)
	} finally {
		raw.fill(0)
	}

	if (crypto !== nodeCrypto) return createX25519PrivateKey(priv32, crypto)
	const cached = identityKeyCache.get(priv32)
	if (cached && equalBytes(cached.digest, digest)) return cached.key
	const key = createX25519PrivateKey(priv32, crypto)
	identityKeyCache.set(priv32, { key, digest })
	return key
}

const generateBaseKeyPair = (crypto: X25519CryptoOps) => {
	const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519')
	const spki = publicKey.export({ format: 'der', type: 'spki' })
	if (!isUint8Bytes(spki) || spki.length !== 44 || !equalBytes(spki.subarray(0, 12), X25519_SPKI_PREFIX)) {
		throw new Error('invalid x25519 spki')
	}

	const pub = new Uint8Array(33)
	pub[0] = KEY_TYPE
	pub.set(spki.subarray(12, 44), 1)
	return { pub, privateKey }
}

const writeSignedVarint = (out: Uint8Array, off: number, value: number): number => {
	if (value < 0x8000_0000) return writeVarint(out, off, value)
	let v = value >>> 0
	for (let i = 0; i < 4; i++) {
		out[off++] = (v & 0x7f) | 0x80
		v >>>= 7
	}

	out[off++] = (v & 0x0f) | 0xf0
	out.fill(0xff, off, off + 4)
	out[off + 4] = 0x01
	return off + 5
}

/**
 * Builds a fresh outgoing session from a peer's pre-key bundle using the core
 * for signature verification and `node:crypto` for X25519 + HKDF. Returns
 * `undefined` on any invalid input, identity change, failed signature, or
 * crypto failure so the caller falls back to the core snapshot path.
 */
export const buildSessionFromBundle = (
	local: LocalIdentity,
	peerIdentity: Uint8Array | null | undefined,
	bundle: PreKeyBundle,
	format: 'legacy' | 'native',
	deps?: BundleDeps
): StoredSession | undefined => {
	const crypto = deps?.crypto ?? nodeCrypto
	const verifySig = deps?.verifySignature ?? verifySignature
	if (!hasBundleCrypto(crypto) || typeof verifySig !== 'function') return undefined
	const idPair = local?.identityKeyPair
	const spk = bundle?.signedPreKey
	const pk = bundle?.preKey
	if (!isU32(local?.registrationId) || !isUint8Bytes(idPair?.public) || !isUint8Bytes(idPair?.private)) return undefined
	const localId33 = idPair.private.length === 32 ? normalizeIdentity33(idPair.public) : undefined
	if (!localId33 || !isU32(bundle?.registrationId) || !isKey33(bundle.identityKey)) return undefined
	if (!isU32(spk?.keyId) || !isKey33(spk?.publicKey) || !isUint8Bytes(spk?.signature) || spk.signature.length !== 64) {
		return undefined
	}

	if (pk !== undefined && (!isU32(pk?.keyId) || !isKey33(pk?.publicKey))) return undefined
	if (peerIdentity != null) {
		const normPeer = isUint8Bytes(peerIdentity) ? normalizeIdentity33(peerIdentity) : undefined
		if (!normPeer || !equalBytes(normPeer, bundle.identityKey)) return undefined
	}

	// Verify the signed pre-key in the core before making or importing any keys.
	try {
		if (!verifySig(bundle.identityKey, spk.publicKey, spk.signature)) return undefined
	} catch {
		return undefined
	}

	let secretInput: Uint8Array | undefined
	let master: Uint8Array | undefined
	let sendRatchet: { rootKey: Uint8Array; chainKey: Uint8Array } | undefined
	let ownRatchetPriv: Uint8Array | undefined
	try {
		const localPrivKey = getLocalIdentityKey(idPair.private, crypto)
		const remoteIdKey = createX25519PublicKey(bundle.identityKey, crypto)
		const remoteSpkKey = createX25519PublicKey(spk.publicKey, crypto)
		const remoteOpkKey = pk ? createX25519PublicKey(pk.publicKey, crypto) : undefined
		const base = deps?.generateBaseKeyPair ? deps.generateBaseKeyPair() : generateBaseKeyPair(crypto)

		secretInput = new Uint8Array(remoteOpkKey ? 160 : 128)
		secretInput.fill(0xff, 0, 32)
		const putDh = (priv: nodeCrypto.KeyObject, pub: nodeCrypto.KeyObject, offset: number) => {
			const secret = dhAgreement(priv, pub, crypto)
			try {
				secretInput!.set(secret, offset)
			} finally {
				secret.fill(0)
			}
		}

		putDh(localPrivKey, remoteSpkKey, 32)
		putDh(base.privateKey, remoteIdKey, 64)
		putDh(base.privateKey, remoteSpkKey, 96)
		if (remoteOpkKey) putDh(base.privateKey, remoteOpkKey, 128)

		master = new Uint8Array(crypto.hkdfSync('sha256', secretInput, ZERO_SALT_32, WHISPER_TEXT_INFO, 64))
		const ratchet = deps?.generateRatchetKeyPair ? deps.generateRatchetKeyPair() : generateRatchetKeyPair(crypto)
		if (!deps?.generateRatchetKeyPair) ownRatchetPriv = ratchet.priv
		sendRatchet = calculateRatchet(master.subarray(0, 32), ratchet.privateKey, remoteSpkKey, crypto)
		const recvChainKey = master.subarray(32, 64)

		if (format === 'native') {
			const pendingLen =
				(pk !== undefined ? 1 + varintSize(pk.keyId) : 0) + 36 + (spk.keyId >= 0x8000_0000 ? 10 : varintSize(spk.keyId))
			const sessionLen =
				332 + varintSize(pendingLen) + pendingLen + varintSize(bundle.registrationId) + varintSize(local.registrationId)
			const out = new Uint8Array(1 + varintSize(sessionLen) + sessionLen)
			out[0] = 0x0a
			let off = writeVarint(out, 1, sessionLen)
			const put = (tag: number, bytes: Uint8Array) => {
				out[off++] = tag
				out[off++] = bytes.length
				out.set(bytes, off)
				off += bytes.length
			}

			const putU32 = (tag: number, val: number) => {
				out[off++] = tag
				off = writeVarint(out, off, val)
			}

			putU32(0x08, 3)
			put(0x12, localId33)
			put(0x1a, bundle.identityKey)
			put(0x22, sendRatchet.rootKey)
			putU32(0x28, 0)
			putU32(0x32, 107)
			put(0x0a, ratchet.pub)
			put(0x12, ratchet.priv)
			out.set(CHAIN_HEADER, off)
			off += 4
			put(0x12, sendRatchet.chainKey)
			putU32(0x3a, 73)
			put(0x0a, spk.publicKey)
			out.set(CHAIN_HEADER, off)
			off += 4
			put(0x12, recvChainKey)
			putU32(0x4a, pendingLen)
			if (pk !== undefined) putU32(0x08, pk.keyId)
			put(0x12, base.pub)
			out[off++] = 0x18
			off = writeSignedVarint(out, off, spk.keyId)
			putU32(0x50, bundle.registrationId)
			putU32(0x58, local.registrationId)
			putU32(0x60, 0)
			put(0x6a, base.pub)
			return out
		}

		const baseKey = toBase64(base.pub)
		const ratchetPub = toBase64(ratchet.pub)
		const spkPub = toBase64(spk.publicKey)
		const entry: LegacyEntryJson = {
			registrationId: bundle.registrationId,
			currentRatchet: {
				ephemeralKeyPair: { pubKey: ratchetPub, privKey: toBase64(ratchet.priv) },
				lastRemoteEphemeralKey: spkPub,
				previousCounter: 0,
				rootKey: toBase64(sendRatchet.rootKey)
			},
			indexInfo: {
				baseKey,
				baseKeyType: 1,
				closed: -1,
				used: 1,
				created: 0,
				remoteIdentityKey: toBase64(bundle.identityKey)
			},
			_chains: {
				[ratchetPub]: { chainKey: { counter: -1, key: toBase64(sendRatchet.chainKey) }, chainType: 1, messageKeys: {} },
				[spkPub]: { chainKey: { counter: -1, key: toBase64(recvChainKey) }, chainType: 2, messageKeys: {} }
			},
			pendingPreKey: { preKeyId: pk?.keyId, signedKeyId: spk.keyId, baseKey }
		}
		return { _sessions: { [baseKey]: entry }, version: 'v1' } as LegacySessionRecord
	} catch {
		return undefined
	} finally {
		secretInput?.fill(0)
		master?.fill(0)
		sendRatchet?.rootKey.fill(0)
		sendRatchet?.chainKey.fill(0)
		ownRatchetPriv?.fill(0)
	}
}
