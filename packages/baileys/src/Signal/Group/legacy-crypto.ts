/**
 * The libsignal-node primitives the deprecated `Signal/Group` modules were
 * written against, implemented on node crypto and @whiskeysockets/baileys-core
 * so they no longer need the `libsignal` package.
 */
import {
	calculateSignature as coreSign,
	generateKeyPair as coreKeyPair,
	verifySignature as coreVerify
} from '@whiskeysockets/baileys-core'
import { createCipheriv, createDecipheriv, createHmac, hkdfSync } from 'crypto'
import { generateSignalPubKey } from '../../Utils/crypto'

let warned = false
/** Emitted once per process, the first time any `Signal/Group` module is loaded. */
export const warnDeprecatedGroupModules = () => {
	if (warned) return
	warned = true
	process.emitWarning(
		"baileys/lib/Signal/Group is deprecated and will be removed in the next major. Group encryption now runs in @whiskeysockets/baileys-core; use the socket's signalRepository (encryptGroupMessage, decryptGroupMessage, processSenderKeyDistributionMessage) instead.",
		{ type: 'DeprecationWarning', code: 'BAILEYS_SIGNAL_GROUP' }
	)
}

warnDeprecatedGroupModules()

/** AES-256-CBC, as libsignal's `crypto.encrypt(key, data, iv)`. */
export function encrypt(key: Uint8Array, data: Uint8Array, iv: Uint8Array): Buffer {
	const cipher = createCipheriv('aes-256-cbc', key, iv)
	return Buffer.concat([cipher.update(data), cipher.final()])
}

/** AES-256-CBC, as libsignal's `crypto.decrypt(key, data, iv)`. */
export function decrypt(key: Uint8Array, data: Uint8Array, iv: Uint8Array): Buffer {
	const decipher = createDecipheriv('aes-256-cbc', key, iv)
	return Buffer.concat([decipher.update(data), decipher.final()])
}

/** HMAC-SHA256, as libsignal's `crypto.calculateMAC(key, data)`. */
export function calculateMAC(key: Uint8Array, data: Uint8Array): Buffer {
	return createHmac('sha256', key).update(data).digest()
}

/** HKDF-SHA256 split into 32-byte chunks, as libsignal's `crypto.deriveSecrets`. */
export function deriveSecrets(input: Uint8Array, salt: Uint8Array, info: Uint8Array, chunks = 3): Buffer[] {
	if (chunks < 1 || chunks > 3) throw new Error('chunks must be between 1 and 3')
	const okm = Buffer.from(hkdfSync('sha256', input, salt, info, 32 * chunks))
	return Array.from({ length: chunks }, (_, i) => okm.subarray(i * 32, (i + 1) * 32))
}

/** As libsignal's `curve.generateKeyPair()`: `pubKey` carries the 0x05 type byte. */
export function generateKeyPair(): { pubKey: Buffer; privKey: Buffer } {
	const { pubKey, privKey } = coreKeyPair()
	return { pubKey: Buffer.from(pubKey), privKey: Buffer.from(privKey) }
}

export function calculateSignature(privKey: Uint8Array, message: Uint8Array): Buffer {
	return Buffer.from(coreSign(privKey, message))
}

/** True for a valid signature, as libsignal's `curve.verifySignature`. */
export function verifySignature(pubKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean {
	return coreVerify(generateSignalPubKey(pubKey), message, signature)
}
