/**
 * Curve25519: X25519 agreement and XEdDSA signatures, run in the core.
 *
 * Public keys come out in Signal's serialized form, 33 bytes with a leading
 * 0x05 type byte. Inputs accept that form or the raw 32 bytes.
 */
import {
	calculateAgreement as coreAgreement,
	calculateSignature as coreSign,
	generateKeyPair as coreKeyPair,
	verifySignature as coreVerify
} from '@whiskeysockets/baileys-core'
import { view } from './bytes.js'
import { fromCoreError } from './errors.js'
import type { KeyPair } from './store.js'

const BASE_POINT = new Uint8Array(32)
BASE_POINT[0] = 9

const KEY_TYPE = 0x05

const run = <T>(work: () => T): T => {
	try {
		return work()
	} catch (error) {
		throw fromCoreError(error, 'INVALID_KEY')
	}
}

export const generateKeyPair = (): KeyPair => {
	const { pubKey, privKey } = coreKeyPair()
	return { public: view(pubKey), private: view(privKey) }
}

/** The X25519 public key (33 bytes, 0x05-prefixed) for a private key. */
export const getPublicKey = (privateKey: Uint8Array): Uint8Array => {
	const raw = run(() => coreAgreement(BASE_POINT, privateKey))
	const out = new Uint8Array(33)
	out[0] = KEY_TYPE
	out.set(raw, 1)
	return out
}

/** X25519 shared secret, 32 bytes. */
export const calculateAgreement = (publicKey: Uint8Array, privateKey: Uint8Array): Uint8Array =>
	view(run(() => coreAgreement(publicKey, privateKey)))

/** XEdDSA signature, 64 bytes. */
export const calculateSignature = (privateKey: Uint8Array, message: Uint8Array): Uint8Array =>
	view(run(() => coreSign(privateKey, message)))

/**
 * True when `signature` is a valid XEdDSA signature of `message`. A signature
 * of the wrong length is simply invalid; a malformed key throws `INVALID_KEY`.
 */
export const verifySignature = (publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean => {
	if (signature.length !== 64) return false
	return run(() => coreVerify(publicKey, message, signature))
}
