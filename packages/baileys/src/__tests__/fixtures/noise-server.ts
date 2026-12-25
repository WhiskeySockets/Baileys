import { expect } from '@jest/globals'
import { proto } from 'protococktail'
import { NOISE_WA_HEADER } from '../../Defaults'
import type { KeyPair } from '../../Types'
import { aesDecryptGCM, aesEncryptGCM, Curve, hkdf, sha256 } from '../../Utils/crypto'
import { __testOnly_ivForCounter, makeNoiseHandler } from '../../Utils/noise-handler'
import type { BinaryNode } from '../../WABinary'
import { encodeBinaryNode } from '../../WABinary'

const NOISE_MODE = Buffer.from('Noise_XX_25519_AESGCM_SHA256\0\0\0\0')
const NO_DATA = Buffer.alloc(0)

export const logger: any = { level: 'silent', trace() {}, child: () => logger }

export const frameBytes = (payload: Uint8Array) => {
	const length = Buffer.alloc(3)
	length.writeUIntBE(payload.length, 0, 3)
	return Buffer.concat([length, payload])
}

export const ack = (id: string | number): BinaryNode => ({ tag: 'ack', attrs: { id: `${id}` } })

/** The server's side. Without a handshake that mixed in secrets, all keys come from the name of the protocol. */
export const makeServer = (salt: Uint8Array = NOISE_MODE) => {
	const keys = hkdf(NO_DATA, 64, { salt, info: '' })
	let written = 0
	let read = 0
	return {
		send: (payload: Uint8Array) =>
			frameBytes(aesEncryptGCM(payload, keys.subarray(32), __testOnly_ivForCounter(written++), NO_DATA)),
		/** `start` is where the frame begins, behind the header of the connection */
		read: (wire: Buffer, start = 0) => {
			expect(wire.readUIntBE(start, 3)).toBe(wire.length - start - 3)
			return aesDecryptGCM(wire.subarray(start + 3), keys.subarray(0, 32), __testOnly_ivForCounter(read++), NO_DATA)
		}
	}
}

/** The handshake as WhatsApp's server does it, with certificates of our own. */
const connect = async () => {
	const [client, clientNoise, serverEphemeral, serverStatic, root, intermediate] = Array.from({ length: 6 }, () =>
		Curve.generateKeyPair()
	) as [KeyPair, KeyPair, KeyPair, KeyPair, KeyPair, KeyPair]
	const certificate = (serial: number, key: Uint8Array, issuer: KeyPair) => {
		const { Details } = proto.CertChain.NoiseCertificate
		const details = Details.encode({
			serial,
			issuerSerial: serial - 1,
			key,
			notBefore: 0,
			notAfter: 253_402_300_799
		}).finish()
		return { details, signature: Curve.sign(issuer.private, details) }
	}

	const chain = proto.CertChain.encode({
		intermediate: certificate(1, intermediate.public, root),
		leaf: certificate(2, serverStatic.public, intermediate)
	}).finish()
	const handler = makeNoiseHandler({
		keyPair: client,
		NOISE_HEADER: NOISE_WA_HEADER,
		logger,
		certificateRoot: { publicKey: root.public, serial: 0 }
	})

	let hash: Uint8Array = NOISE_MODE
	let salt: Uint8Array = NOISE_MODE
	let key: Uint8Array = NOISE_MODE
	const authenticate = (data: Uint8Array) => {
		hash = sha256(Buffer.concat([hash, data]))
	}

	const mix = (secret: Uint8Array) => {
		const derived = hkdf(secret, 64, { salt, info: '' })
		salt = derived.subarray(0, 32)
		key = derived.subarray(32)
	}

	const seal = (data: Uint8Array) => {
		const encrypted = aesEncryptGCM(data, key, __testOnly_ivForCounter(0), hash)
		authenticate(encrypted)
		return encrypted
	}

	authenticate(NOISE_WA_HEADER)
	authenticate(client.public)
	handler.encodeFrame(Buffer.from('client hello'))
	authenticate(serverEphemeral.public)
	mix(Curve.sharedKey(serverEphemeral.private, client.public))
	const encryptedStatic = seal(serverStatic.public)
	mix(Curve.sharedKey(serverStatic.private, client.public))
	const payload = seal(chain)
	const serverHello = { ephemeral: serverEphemeral.public, static: encryptedStatic, payload }
	const encryptedNoise = handler.processHandshake(proto.HandshakeMessage.create({ serverHello }), clientNoise)
	expect(aesDecryptGCM(encryptedNoise, key, __testOnly_ivForCounter(1), hash)).toEqual(Buffer.from(clientNoise.public))
	authenticate(encryptedNoise)
	mix(Curve.sharedKey(serverEphemeral.private, clientNoise.public))
	const encryptedPayload = handler.encrypt(Buffer.from('client payload'))
	expect(aesDecryptGCM(encryptedPayload, key, __testOnly_ivForCounter(0), hash).toString()).toBe('client payload')
	return { handler, server: makeServer(salt) }
}

/** Connects, and checks that both sides can read what the other one sends. */
export const exchangeFramesAfterHandshake = async () => {
	const { handler, server } = await connect()
	const received: unknown[] = []
	const onFrame = (node: unknown) => received.push(node)
	// the server may send before the client has ended the handshake
	await handler.decodeFrame(server.send(encodeBinaryNode(ack(0))), onFrame)
	expect(received).toEqual([])
	await handler.finishInit()
	for (let i = 1; i < 5; i++) {
		await handler.decodeFrame(server.send(encodeBinaryNode(ack(i))), onFrame)
		expect(server.read(handler.encodeFrame(Buffer.from(`frame ${i}`))).toString()).toBe(`frame ${i}`)
	}

	expect(received).toEqual([0, 1, 2, 3, 4].map(ack))
}
