import { generateRegistrationId as coreRegistrationId } from '@whiskeysockets/baileys-core'
import { calculateSignature, generateKeyPair } from './curve.js'
import type { KeyPair } from './store.js'

export type PreKey = { keyId: number; keyPair: KeyPair }
export type SignedPreKey = PreKey & { signature: Uint8Array }

const checkKeyId = (keyId: number) => {
	if (!Number.isInteger(keyId) || keyId < 0 || keyId > 0xffff_ffff) {
		throw new RangeError(`invalid key id: ${keyId}`)
	}
}

export const generateIdentityKeyPair = (): KeyPair => generateKeyPair()

/** A random 14-bit registration id. */
export const generateRegistrationId = (): number => coreRegistrationId()

export const generatePreKey = (keyId: number): PreKey => {
	checkKeyId(keyId)
	return { keyId, keyPair: generateKeyPair() }
}

/** A pre-key whose 33-byte public key is signed with the identity key. */
export const generateSignedPreKey = (identityKeyPair: KeyPair, keyId: number): SignedPreKey => {
	checkKeyId(keyId)
	const keyPair = generateKeyPair()
	return { keyId, keyPair, signature: calculateSignature(identityKeyPair.private, keyPair.public) }
}
