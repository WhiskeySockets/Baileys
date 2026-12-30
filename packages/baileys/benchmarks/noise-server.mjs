// The server's side of the Noise connection. `NoiseSession` in baileys-core always takes the client's side.
import { createCipheriv, createDecipheriv, createHash, hkdfSync } from 'node:crypto'

const PROTOCOL = Buffer.from('Noise_XX_25519_AESGCM_SHA256\0\0\0\0')
const EMPTY = Buffer.alloc(0)

const ivOf = counter => {
	const iv = Buffer.alloc(12)
	iv.writeUInt32BE(counter, 8)
	return iv
}

const seal = (key, counter, data, aad = EMPTY) => {
	const cipher = createCipheriv('aes-256-gcm', key, ivOf(counter)).setAAD(aad)
	return Buffer.concat([cipher.update(data), cipher.final(), cipher.getAuthTag()])
}

const unseal = (key, counter, data, aad = EMPTY) => {
	const decipher = createDecipheriv('aes-256-gcm', key, ivOf(counter)).setAAD(aad)
	decipher.setAuthTag(data.subarray(-16))
	return Buffer.concat([decipher.update(data.subarray(0, -16)), decipher.final()])
}

const twoKeys = (chainKey, data) => {
	const keys = Buffer.from(hkdfSync('sha256', data, chainKey, EMPTY, 64))
	return [keys.subarray(0, 32), keys.subarray(32)]
}

const withLength = body => {
	const length = Buffer.alloc(3)
	length.writeUIntBE(body.length, 0, 3)
	return Buffer.concat([length, body])
}

/** Encrypts frames for a client. Without a chain key, for one that skipped the handshake. */
export const makeFrameSealer = (chainKey = PROTOCOL) => {
	const [, key] = twoKeys(chainKey, EMPTY)
	let counter = 0
	return data => withLength(seal(key, counter++, data))
}

/** The certificates that a client checks in the handshake, below a root of our own. */
export const makeCertificates = ({ proto, Curve }, serverKey) => {
	const { NoiseCertificate } = proto.CertChain
	const root = Curve.generateKeyPair()
	const intermediate = Curve.generateKeyPair()
	const issue = (details, signer) => {
		const encoded = NoiseCertificate.Details.encode(details).finish()
		return { details: encoded, signature: Curve.sign(signer.private, encoded) }
	}

	const chain = proto.CertChain.encode({
		intermediate: issue({ serial: 1, issuerSerial: 0, key: intermediate.public }, root),
		leaf: issue({ serial: 2, issuerSerial: 1, key: serverKey.public }, intermediate)
	}).finish()
	return { root: root.public, chain }
}

/**
 * Answers the handshake of one client.
 *
 * @returns a function for the bytes from the client
 */
export const acceptClient = ({ proto, Curve }, { serverKey, chain, send, onOpen, onFrame }) => {
	let buffer = EMPTY
	let hash = PROTOCOL
	let chainKey = PROTOCOL
	let key = PROTOCOL
	let counter = 0
	let received = 0
	let ephemeral
	let readKey
	let sawIntro = false

	const authenticate = data => {
		hash = createHash('sha256').update(hash).update(data).digest()
	}

	const mix = (privateKey, publicKey) => {
		;[chainKey, key] = twoKeys(chainKey, Curve.sharedKey(privateKey, publicKey))
		counter = 0
	}

	const encrypt = data => {
		const sealed = seal(key, counter++, data, hash)
		authenticate(sealed)
		return sealed
	}

	const decrypt = data => {
		const opened = unseal(key, counter++, data, hash)
		authenticate(data)
		return opened
	}

	const handle = frame => {
		if (readKey) return onFrame(unseal(readKey, received++, frame))
		const { clientHello, clientFinish } = proto.HandshakeMessage.decode(frame)
		if (clientHello) {
			authenticate(clientHello.ephemeral)
			ephemeral = Curve.generateKeyPair()
			authenticate(ephemeral.public)
			mix(ephemeral.private, clientHello.ephemeral)
			const encryptedKey = encrypt(serverKey.public)
			mix(serverKey.private, clientHello.ephemeral)
			const serverHello = { ephemeral: ephemeral.public, static: encryptedKey, payload: encrypt(chain) }
			send(withLength(proto.HandshakeMessage.encode({ serverHello }).finish()))
			return
		}

		mix(ephemeral.private, decrypt(clientFinish.static))
		const payload = decrypt(clientFinish.payload)
		;[readKey] = twoKeys(chainKey, EMPTY)
		onOpen(makeFrameSealer(chainKey), payload)
	}

	return data => {
		buffer = Buffer.concat([buffer, data])
		if (!sawIntro) {
			sawIntro = true
			authenticate(buffer.subarray(0, 4))
			buffer = buffer.subarray(4)
		}

		while (buffer.length >= 3 && buffer.length >= 3 + buffer.readUIntBE(0, 3)) {
			const end = 3 + buffer.readUIntBE(0, 3)
			const frame = buffer.subarray(3, end)
			buffer = buffer.subarray(end)
			handle(frame)
		}
	}
}
