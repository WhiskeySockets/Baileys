import { Boom } from '@hapi/boom'
import { ml_kem512 } from '@noble/post-quantum/ml-kem.js'
import { Mutex } from 'async-mutex'
import { NoiseSession } from 'baileys-core'
import { hkdfSync } from 'crypto'
import { proto } from 'protococktail'
import {
	NOISE_IK_MODE,
	NOISE_IKKEM_FS_MODE,
	NOISE_MODE,
	NOISE_XXFALLBACK_MODE,
	NOISE_XXKEM_FS_FALLBACK_MODE,
	NOISE_XXKEM_FS_MODE,
	WA_CERT_DETAILS
} from '../Defaults'
import type { KeyPair, NoiseCertificateRoot, NoiseHandshakeMode, ServerNoiseKeys } from '../Types'
import type { BinaryNode } from '../WABinary'
import { decodeBinaryNode } from '../WABinary'
import { aesDecryptGCM, aesEncryptGCM, Curve, sha256 } from './crypto'
import type { ILogger } from './logger'

const IV_LENGTH = 12
const EDGE_ROUTING_HEADER = Uint8Array.from([0x45, 0x44, 0x00, 0x01])

export const MLKEM512_PUBLIC_KEY_LEN = 800
export const MLKEM512_CIPHERTEXT_LEN = 768
export const MLKEM512_SHARED_SECRET_LEN = 32

const TLV_TAG_KEM_NAME = 0x01
const TLV_TAG_KEM_PUBLIC_KEY = 0x02
const TLV_TAG_CLIENT_IK_CIPHERTEXT = 0x01
const TLV_TAG_CLIENT_IK_EPHEMERAL = 0x03
const TLV_TAG_SERVER_IK_CIPHERTEXT = 0x04

const KEM_NAME_MLKEM512 = Buffer.from('MLKEM512', 'ascii')
const CLIENT_KEM_EPHEMERAL_PREFIX = Uint8Array.from([0x11, 0x00])

/** 814-byte TLV prefix ahead of CertChain in PQ ServerHello.payload */
export const PQ_SERVER_HELLO_TLV_PREFIX_LEN = 3 + KEM_NAME_MLKEM512.length + 3 + MLKEM512_PUBLIC_KEY_LEN
const IK_CIPHERTEXT_TLV_LEN = 3 + MLKEM512_CIPHERTEXT_LEN
const IK_EPHEMERAL_PAYLOAD_LEN = CLIENT_KEM_EPHEMERAL_PREFIX.length + MLKEM512_PUBLIC_KEY_LEN
const IK_EPHEMERAL_TLV_LEN = 3 + IK_EPHEMERAL_PAYLOAD_LEN

/** Retained for consumers of the existing test helper export. */
export const __testOnly_ivForCounter = (counter: number): Uint8Array => {
	const iv = new Uint8Array(IV_LENGTH)
	new DataView(iv.buffer).setUint32(8, counter)
	return iv
}

export const parsePQServerHelloPayload = (
	payload: Uint8Array
): { mlkem512PublicKey: Uint8Array; certChain: Uint8Array } => {
	if (payload.length <= PQ_SERVER_HELLO_TLV_PREFIX_LEN) {
		throw new Boom(
			`PQ ServerHello payload too short: got ${payload.length} bytes, need > ${PQ_SERVER_HELLO_TLV_PREFIX_LEN}`,
			{ statusCode: 400 }
		)
	}

	if (payload[0] !== TLV_TAG_KEM_NAME) {
		throw new Boom(
			`unexpected PQ ServerHello KEM name TLV tag: expected 0x01, got 0x${payload[0]!.toString(16).padStart(2, '0')}`,
			{ statusCode: 400 }
		)
	}

	const nameLen = (payload[1]! << 8) | payload[2]!
	if (
		nameLen !== KEM_NAME_MLKEM512.length ||
		!Buffer.from(payload.subarray(3, 3 + nameLen)).equals(KEM_NAME_MLKEM512)
	) {
		throw new Boom('unexpected PQ ServerHello KEM algorithm name (expected MLKEM512)', { statusCode: 400 })
	}

	const pkOffset = 3 + nameLen
	if (payload[pkOffset] !== TLV_TAG_KEM_PUBLIC_KEY) {
		throw new Boom(
			`unexpected PQ ServerHello public key TLV tag: expected 0x02, got 0x${payload[pkOffset]!.toString(16).padStart(2, '0')}`,
			{ statusCode: 400 }
		)
	}

	const pkLen = (payload[pkOffset + 1]! << 8) | payload[pkOffset + 2]!
	if (pkLen !== MLKEM512_PUBLIC_KEY_LEN) {
		throw new Boom(
			`unexpected PQ ServerHello ML-KEM-512 public key length: expected ${MLKEM512_PUBLIC_KEY_LEN}, got ${pkLen}`,
			{ statusCode: 400 }
		)
	}

	const pkStart = pkOffset + 3
	const pkEnd = pkStart + pkLen
	return {
		mlkem512PublicKey: new Uint8Array(payload.subarray(pkStart, pkEnd)),
		certChain: payload.subarray(pkEnd)
	}
}

export const encodePQIKClientCiphertextTLV = (ct: Uint8Array): Uint8Array => {
	if (ct.length !== MLKEM512_CIPHERTEXT_LEN) {
		throw new Boom(`invalid ML-KEM-512 ciphertext length: expected ${MLKEM512_CIPHERTEXT_LEN}, got ${ct.length}`, {
			statusCode: 400
		})
	}

	const out = new Uint8Array(IK_CIPHERTEXT_TLV_LEN)
	out[0] = TLV_TAG_CLIENT_IK_CIPHERTEXT
	out[1] = (MLKEM512_CIPHERTEXT_LEN >> 8) & 0xff
	out[2] = MLKEM512_CIPHERTEXT_LEN & 0xff
	out.set(ct, 3)
	return out
}

export const encodePQIKClientEphemeralTLV = (ephPayload: Uint8Array): Uint8Array => {
	if (ephPayload.length !== IK_EPHEMERAL_PAYLOAD_LEN) {
		throw new Boom(
			`invalid PQ ephemeral payload length: expected ${IK_EPHEMERAL_PAYLOAD_LEN}, got ${ephPayload.length}`,
			{ statusCode: 400 }
		)
	}

	const out = new Uint8Array(IK_EPHEMERAL_TLV_LEN)
	out[0] = TLV_TAG_CLIENT_IK_EPHEMERAL
	out[1] = (IK_EPHEMERAL_PAYLOAD_LEN >> 8) & 0xff
	out[2] = IK_EPHEMERAL_PAYLOAD_LEN & 0xff
	out.set(ephPayload, 3)
	return out
}

export const decodePQIKServerCiphertextTLV = (tlv: Uint8Array): Uint8Array => {
	if (tlv.length !== IK_CIPHERTEXT_TLV_LEN) {
		throw new Boom(
			`invalid PQ ServerHello extendedCiphertext TLV length: expected ${IK_CIPHERTEXT_TLV_LEN}, got ${tlv.length}`,
			{ statusCode: 400 }
		)
	}

	if (tlv[0] !== TLV_TAG_SERVER_IK_CIPHERTEXT) {
		throw new Boom(
			`unexpected PQ ServerHello extendedCiphertext TLV tag: expected 0x04, got 0x${tlv[0]!.toString(16).padStart(2, '0')}`,
			{ statusCode: 400 }
		)
	}

	const ctLen = (tlv[1]! << 8) | tlv[2]!
	if (ctLen !== MLKEM512_CIPHERTEXT_LEN) {
		throw new Boom(
			`unexpected PQ ServerHello ML-KEM-512 ciphertext length: expected ${MLKEM512_CIPHERTEXT_LEN}, got ${ctLen}`,
			{ statusCode: 400 }
		)
	}

	return tlv.subarray(3)
}

type NoiseSessionLike = {
	readonly isFinished: boolean
	authenticate(data: Uint8Array): void
	encrypt(plaintext: Uint8Array): Uint8Array
	decrypt(ciphertext: Uint8Array): Uint8Array
	mixIntoKey(data: Uint8Array): void
	finishInit(): void
	encodeFrameRaw(data: Uint8Array): Uint8Array
	feedFrames(data: Uint8Array): void
	nextFrameRaw(): Uint8Array | undefined
}

const buildIntroHeader = (noiseHeader: Uint8Array, routingInfo?: Buffer | Uint8Array): Buffer => {
	if (routingInfo?.length) {
		const header = Buffer.alloc(EDGE_ROUTING_HEADER.length + 3 + routingInfo.length + noiseHeader.length)
		header.set(EDGE_ROUTING_HEADER, 0)
		header[4] = (routingInfo.length >> 16) & 0xff
		header[5] = (routingInfo.length >> 8) & 0xff
		header[6] = routingInfo.length & 0xff
		header.set(routingInfo, 7)
		header.set(noiseHeader, 7 + routingInfo.length)
		return header
	}

	return Buffer.from(noiseHeader)
}

/**
 * Pure TypeScript Noise symmetric state + 3-byte framing session supporting
 * arbitrary Noise protocol names (including >32-byte PQ and fallback names).
 */
class JsNoiseSession implements NoiseSessionLike {
	private hash: Buffer = Buffer.alloc(32)
	private salt: Buffer = Buffer.alloc(32)
	private encKey: Buffer = Buffer.alloc(32)
	private decKey: Buffer = Buffer.alloc(32)
	private readCounter = 0
	private writeCounter = 0
	private _isFinished = false
	private introHeader: Buffer | undefined
	private inBytes: Buffer = Buffer.alloc(0)
	private queuedFrames: Uint8Array[] = []

	constructor(pattern: string, noiseHeader: Uint8Array, routingInfo?: Buffer | Uint8Array) {
		this.introHeader = buildIntroHeader(noiseHeader, routingInfo)
		this.resetHandshake(pattern, noiseHeader)
	}

	get isFinished(): boolean {
		return this._isFinished
	}

	resetHandshake(pattern: string, noiseHeader: Uint8Array): void {
		const nameBytes = Buffer.from(pattern, 'utf8')
		if (nameBytes.length <= 32) {
			this.hash = Buffer.alloc(32)
			nameBytes.copy(this.hash)
		} else {
			this.hash = sha256(nameBytes)
		}

		this.salt = Buffer.from(this.hash)
		this.encKey = Buffer.from(this.hash)
		this.decKey = Buffer.from(this.hash)
		this.readCounter = 0
		this.writeCounter = 0
		this._isFinished = false
		this.authenticate(noiseHeader)
	}

	authenticate(data: Uint8Array): void {
		if (!this._isFinished) {
			this.hash = sha256(Buffer.concat([this.hash, Buffer.from(data)]))
		}
	}

	private generateIV(counter: number): Uint8Array {
		const iv = new Uint8Array(IV_LENGTH)
		new DataView(iv.buffer).setUint32(8, counter)
		return iv
	}

	encrypt(plaintext: Uint8Array): Uint8Array {
		const iv = this.generateIV(this.writeCounter++)
		const aad = this._isFinished ? Buffer.alloc(0) : this.hash
		const result = aesEncryptGCM(plaintext, this.encKey, iv, aad)
		if (!this._isFinished) {
			this.authenticate(result)
		}

		return result
	}

	decrypt(ciphertext: Uint8Array): Uint8Array {
		const iv = this.generateIV(this._isFinished ? this.readCounter++ : this.writeCounter++)
		const aad = this._isFinished ? Buffer.alloc(0) : this.hash
		const result = aesDecryptGCM(ciphertext, this.decKey, iv, aad)
		if (!this._isFinished) {
			this.authenticate(ciphertext)
		}

		return result
	}

	private localHKDF(data: Uint8Array): [Buffer, Buffer] {
		const key = Buffer.from(hkdfSync('sha256', data, this.salt, Buffer.alloc(0), 64))
		return [key.subarray(0, 32), key.subarray(32, 64)]
	}

	mixIntoKey(data: Uint8Array): void {
		const [write, read] = this.localHKDF(data)
		this.salt = write
		this.encKey = read
		this.decKey = read
		this.readCounter = 0
		this.writeCounter = 0
	}

	finishInit(): void {
		const [write, read] = this.localHKDF(Buffer.alloc(0))
		this.encKey = write
		this.decKey = read
		this.hash = Buffer.alloc(0)
		this.readCounter = 0
		this.writeCounter = 0
		this._isFinished = true
	}

	encodeFrameRaw(data: Uint8Array): Uint8Array {
		const payload = this._isFinished ? this.encrypt(data) : data
		const intro = this.introHeader
		this.introHeader = undefined
		const introLen = intro ? intro.length : 0
		const frame = Buffer.alloc(introLen + 3 + payload.length)
		if (intro) {
			intro.copy(frame, 0)
		}

		frame[introLen] = (payload.length >> 16) & 0xff
		frame[introLen + 1] = (payload.length >> 8) & 0xff
		frame[introLen + 2] = payload.length & 0xff
		frame.set(payload, introLen + 3)
		return frame
	}

	feedFrames(data: Uint8Array): void {
		this.inBytes = Buffer.concat([this.inBytes, Buffer.from(data)])
		while (this.inBytes.length >= 3) {
			const size = (this.inBytes[0]! << 16) | (this.inBytes[1]! << 8) | this.inBytes[2]!
			if (this.inBytes.length < size + 3) {
				break
			}

			const frame = this.inBytes.subarray(3, size + 3)
			this.inBytes = this.inBytes.subarray(size + 3)
			this.queuedFrames.push(new Uint8Array(frame))
		}
	}

	nextFrameRaw(): Uint8Array | undefined {
		const raw = this.queuedFrames.shift()
		if (!raw) {
			return undefined
		}

		return this._isFinished ? this.decrypt(raw) : raw
	}
}

type NoiseCertificateDetails = {
	serial: number
	issuerSerial: number
	key: Uint8Array
	details: Uint8Array
	signature: Uint8Array
}

const invalidCertificate = (message: string) => new Boom(message, { statusCode: 400 })

const parseNoiseCertificate = (cert: proto.CertChain.INoiseCertificate | null | undefined, name: string) => {
	if (!cert?.details?.length || !cert?.signature?.length) {
		throw invalidCertificate(`invalid noise ${name} certificate`)
	}

	let details: proto.CertChain.NoiseCertificate.Details
	try {
		details = proto.CertChain.NoiseCertificate.Details.decode(cert.details)
	} catch {
		throw invalidCertificate(`invalid noise ${name} certificate details`)
	}

	const { serial, issuerSerial, key } = details
	if (serial === null || serial === undefined) {
		throw invalidCertificate(`noise ${name} certificate is missing its serial`)
	}

	if (issuerSerial === null || issuerSerial === undefined) {
		throw invalidCertificate(`noise ${name} certificate is missing its issuer serial`)
	}

	if (!key?.length) {
		throw invalidCertificate(`noise ${name} certificate is missing its key`)
	}

	return { serial, issuerSerial, key, details: cert.details, signature: cert.signature } as NoiseCertificateDetails
}

/**
 * Verifies the certificate chain the server sends in its Noise hello, the same way
 * WhatsApp Web does (WAVerifyChainCertificateWA6):
 * - the intermediate is issued (issuer serial) and signed by the pinned WhatsApp root,
 * - the leaf is issued (issuer serial) and signed by the intermediate,
 * - the leaf key is the server static key from this handshake.
 * Without the last check a valid chain could be replayed next to any other static key.
 * Throws a Boom with status 400 when any check fails.
 */
export const verifyNoiseCertificateChain = (
	certChain: Uint8Array,
	serverStaticKey: Uint8Array,
	root: NoiseCertificateRoot = { publicKey: WA_CERT_DETAILS.PUBLIC_KEY, serial: WA_CERT_DETAILS.SERIAL }
) => {
	let decoded: proto.CertChain
	try {
		decoded = proto.CertChain.decode(certChain)
	} catch {
		throw invalidCertificate('invalid noise certificate chain')
	}

	const intermediate = parseNoiseCertificate(decoded.intermediate, 'intermediate')
	if (intermediate.issuerSerial !== (root.serial ?? 0)) {
		throw invalidCertificate('noise intermediate certificate was not issued by the root')
	}

	if (!Curve.verify(Buffer.from(root.publicKey), intermediate.details, intermediate.signature)) {
		throw invalidCertificate('noise intermediate certificate signature invalid')
	}

	const leaf = parseNoiseCertificate(decoded.leaf, 'leaf')
	if (leaf.issuerSerial !== intermediate.serial) {
		throw invalidCertificate('noise leaf certificate was not issued by the intermediate')
	}

	if (!Curve.verify(intermediate.key, leaf.details, leaf.signature)) {
		throw invalidCertificate('noise certificate signature invalid')
	}

	if (!Buffer.from(leaf.key).equals(Buffer.from(serverStaticKey))) {
		throw invalidCertificate('noise leaf certificate key does not match the server static key')
	}
}

type OnNoiseFrame = (frame: Uint8Array | BinaryNode) => void

const runNoise = <T>(operation: () => T): T => {
	try {
		return operation()
	} catch (error) {
		throw error instanceof Error ? error : new Error(String(error))
	}
}

export const makeNoiseHandler = ({
	keyPair: { private: privateKey, public: publicKey },
	NOISE_HEADER,
	logger,
	routingInfo,
	certificateRoot,
	mode = 'classical',
	serverNoiseKeys
}: {
	keyPair: KeyPair
	NOISE_HEADER: Uint8Array
	logger: ILogger
	routingInfo?: Buffer | undefined
	/** overrides WhatsApp's root for the server certificate check; only for test servers */
	certificateRoot?: NoiseCertificateRoot
	/** `'classical'` (default) or `'pq'` (`XXkem-FS` / `IKkem-FS` / `XXkem-FSfallback`) */
	mode?: NoiseHandshakeMode
	/** cached server keys for 0-RTT Noise `IK` or `IKkem-FS` resumption */
	serverNoiseKeys?: ServerNoiseKeys
}) => {
	logger = logger.child({ class: 'ns' })

	const usePQ = mode === 'pq'
	const canResumePQ =
		usePQ &&
		serverNoiseKeys?.staticKey?.length === 32 &&
		serverNoiseKeys.mlkem512PublicKey?.length === MLKEM512_PUBLIC_KEY_LEN
	const canResumeClassical = !usePQ && serverNoiseKeys?.staticKey?.length === 32
	const useJsSession = usePQ || canResumeClassical

	const initialPattern = usePQ
		? canResumePQ
			? NOISE_IKKEM_FS_MODE
			: NOISE_XXKEM_FS_MODE
		: canResumeClassical
			? NOISE_IK_MODE
			: NOISE_MODE

	const jsSession = useJsSession ? new JsNoiseSession(initialPattern, NOISE_HEADER, routingInfo) : undefined
	const session: NoiseSessionLike = jsSession
		? jsSession
		: runNoise(() => new NoiseSession(publicKey, NOISE_HEADER, routingInfo))

	let ephemeralKemSecretKey: Uint8Array | undefined
	const decodeFrameMutex = new Mutex()
	let waitingForClientFinish = false
	let pendingOnFrame: OnNoiseFrame | undefined

	const authenticate = (data: Uint8Array) => session.authenticate(data)
	const encrypt = (data: Uint8Array) => runNoise(() => session.encrypt(data))
	const decrypt = (data: Uint8Array) => runNoise(() => session.decrypt(data))
	const mixIntoKey = (data: Uint8Array) => runNoise(() => session.mixIntoKey(data))

	const finishXXServerHello = (
		serverHello: proto.HandshakeMessage.IServerHello,
		noiseKey: KeyPair,
		clientPayloadBytes: Uint8Array,
		isPQ: boolean
	): { clientFinish: proto.IHandshakeMessage; serverNoiseKeys: ServerNoiseKeys } => {
		if (!serverHello.ephemeral?.length || !serverHello.static?.length || !serverHello.payload?.length) {
			throw new Boom('invalid noise server hello', { statusCode: 400 })
		}

		authenticate(serverHello.ephemeral)
		mixIntoKey(Curve.sharedKey(privateKey, serverHello.ephemeral))

		const serverStaticKey = decrypt(serverHello.static)
		if (serverStaticKey.length !== 32) {
			throw new Boom(`unexpected server static key length: ${serverStaticKey.length}`, { statusCode: 400 })
		}

		mixIntoKey(Curve.sharedKey(privateKey, serverStaticKey))

		const decryptedPayload = decrypt(serverHello.payload)
		let certChain = decryptedPayload
		let serverMlkem512Pub: Uint8Array | undefined
		if (isPQ) {
			const parsed = parsePQServerHelloPayload(decryptedPayload)
			serverMlkem512Pub = parsed.mlkem512PublicKey
			certChain = parsed.certChain
		}

		verifyNoiseCertificateChain(certChain, serverStaticKey, certificateRoot)

		let extendedCiphertext: Uint8Array | undefined
		if (isPQ && serverMlkem512Pub) {
			// KEM step runs immediately after ServerHello.payload and BEFORE ClientFinish.static.
			const { cipherText, sharedSecret } = ml_kem512.encapsulate(serverMlkem512Pub)
			authenticate(cipherText)
			mixIntoKey(sharedSecret)
			extendedCiphertext = cipherText
		}

		const encryptedStatic = encrypt(noiseKey.public)
		mixIntoKey(Curve.sharedKey(noiseKey.private, serverHello.ephemeral))
		const encryptedPayload = encrypt(clientPayloadBytes)

		waitingForClientFinish = true
		return {
			clientFinish: {
				clientFinish: {
					static: encryptedStatic,
					payload: encryptedPayload,
					...(extendedCiphertext ? { extendedCiphertext } : {})
				}
			},
			serverNoiseKeys: {
				staticKey: new Uint8Array(serverStaticKey),
				...(serverMlkem512Pub ? { mlkem512PublicKey: serverMlkem512Pub } : {})
			}
		}
	}

	const drainFrames = async (onFrame: OnNoiseFrame) => {
		let rawFrame = runNoise(() => session.nextFrameRaw())
		while (rawFrame) {
			const frame = session.isFinished ? await decodeBinaryNode(Buffer.from(rawFrame)) : rawFrame
			if (logger.level === 'trace') {
				logger.trace({ msg: frame instanceof Uint8Array ? undefined : frame.attrs.id }, 'recv frame')
			}

			onFrame(frame)
			rawFrame = runNoise(() => session.nextFrameRaw())
		}
	}

	return {
		encrypt,
		decrypt,
		authenticate,
		mixIntoKey,
		buildClientHello: (noiseKey: KeyPair, clientPayloadBytes: Uint8Array): proto.IHandshakeMessage => {
			if (!useJsSession) {
				return { clientHello: { ephemeral: publicKey } }
			}

			if (canResumePQ && serverNoiseKeys?.mlkem512PublicKey) {
				// Noise_IKkem-FS+X25519+MLKEM512+AESGCM256+SHA256
				// Pre-message `<- s` (X25519 static ONLY)
				authenticate(serverNoiseKeys.staticKey)
				authenticate(publicKey)

				const { cipherText: ct1, sharedSecret: ss1 } = ml_kem512.encapsulate(serverNoiseKeys.mlkem512PublicKey)
				authenticate(ct1)
				mixIntoKey(ss1)

				const ephKem = ml_kem512.keygen()
				ephemeralKemSecretKey = ephKem.secretKey
				const ephPayload = new Uint8Array(IK_EPHEMERAL_PAYLOAD_LEN)
				ephPayload.set(CLIENT_KEM_EPHEMERAL_PREFIX, 0)
				ephPayload.set(ephKem.publicKey, 2)
				authenticate(ephPayload)

				mixIntoKey(Curve.sharedKey(privateKey, serverNoiseKeys.staticKey))

				// Combined `s || payload` in ClientHello.payload (ClientHello.static is unset)
				const combined = new Uint8Array(noiseKey.public.length + clientPayloadBytes.length)
				combined.set(noiseKey.public, 0)
				combined.set(clientPayloadBytes, noiseKey.public.length)
				const encryptedCombined = encrypt(combined)

				mixIntoKey(Curve.sharedKey(noiseKey.private, serverNoiseKeys.staticKey))

				return {
					clientHello: {
						ephemeral: publicKey,
						payload: encryptedCombined,
						extendedCiphertext: encodePQIKClientCiphertextTLV(ct1),
						extendedEphemeral: encodePQIKClientEphemeralTLV(ephPayload),
						pqMode: proto.HandshakeMessage.HandshakePqMode.IKKEM_FS
					}
				}
			}

			if (usePQ) {
				authenticate(publicKey)
				return {
					clientHello: {
						ephemeral: publicKey,
						pqMode: proto.HandshakeMessage.HandshakePqMode.XXKEM_FS
					}
				}
			}

			if (canResumeClassical && serverNoiseKeys) {
				// Noise_IK_25519_AESGCM_SHA256
				authenticate(serverNoiseKeys.staticKey)
				authenticate(publicKey)
				mixIntoKey(Curve.sharedKey(privateKey, serverNoiseKeys.staticKey))
				const encryptedStatic = encrypt(noiseKey.public)
				mixIntoKey(Curve.sharedKey(noiseKey.private, serverNoiseKeys.staticKey))
				const encryptedPayload = encrypt(clientPayloadBytes)

				return {
					clientHello: {
						ephemeral: publicKey,
						static: encryptedStatic,
						payload: encryptedPayload
					}
				}
			}

			authenticate(publicKey)
			return { clientHello: { ephemeral: publicKey } }
		},
		processServerHello: (
			{ serverHello }: proto.HandshakeMessage,
			noiseKey: KeyPair,
			clientPayloadBytes: Uint8Array
		): { clientFinish?: proto.IHandshakeMessage; serverNoiseKeys?: ServerNoiseKeys } => {
			if (!serverHello?.ephemeral?.length || !serverHello.payload?.length) {
				throw new Boom('invalid noise server hello', { statusCode: 400 })
			}

			if (canResumePQ) {
				if (serverHello.static?.length) {
					// Server rejected IKkem-FS -> fallback to Noise_XXkem-FSfallback
					jsSession!.resetHandshake(NOISE_XXKEM_FS_FALLBACK_MODE, NOISE_HEADER)
					authenticate(publicKey)
					return finishXXServerHello(serverHello, noiseKey, clientPayloadBytes, true)
				}

				if (!serverHello.extendedCiphertext?.length || !ephemeralKemSecretKey) {
					throw new Boom('missing IKkem-FS server extendedCiphertext', { statusCode: 400 })
				}

				authenticate(serverHello.ephemeral)
				const ct2 = decodePQIKServerCiphertextTLV(serverHello.extendedCiphertext)
				const ss2 = ml_kem512.decapsulate(ct2, ephemeralKemSecretKey)
				authenticate(ct2)
				mixIntoKey(ss2)
				mixIntoKey(Curve.sharedKey(privateKey, serverHello.ephemeral))
				mixIntoKey(Curve.sharedKey(noiseKey.private, serverHello.ephemeral))
				decrypt(serverHello.payload)
				return {}
			}

			if (canResumeClassical) {
				if (serverHello.static?.length) {
					// Server rejected classical IK -> fallback to Noise_XXfallback
					jsSession!.resetHandshake(NOISE_XXFALLBACK_MODE, NOISE_HEADER)
					authenticate(publicKey)
					return finishXXServerHello(serverHello, noiseKey, clientPayloadBytes, false)
				}

				authenticate(serverHello.ephemeral)
				mixIntoKey(Curve.sharedKey(privateKey, serverHello.ephemeral))
				mixIntoKey(Curve.sharedKey(noiseKey.private, serverHello.ephemeral))
				decrypt(serverHello.payload)
				return {}
			}

			return finishXXServerHello(serverHello, noiseKey, clientPayloadBytes, usePQ)
		},
		finishInit: () =>
			decodeFrameMutex.runExclusive(async () => {
				runNoise(() => session.finishInit())
				waitingForClientFinish = false
				logger.trace('Noise handler transitioned to Transport state')
				const onFrame = pendingOnFrame
				pendingOnFrame = undefined
				if (onFrame) await drainFrames(onFrame)
			}),
		processHandshake: ({ serverHello }: proto.HandshakeMessage, noiseKey: KeyPair) => {
			if (!serverHello?.ephemeral?.length || !serverHello.static?.length || !serverHello.payload?.length) {
				throw new Boom('invalid noise server hello', { statusCode: 400 })
			}

			authenticate(serverHello.ephemeral)
			mixIntoKey(Curve.sharedKey(privateKey, serverHello.ephemeral))

			const serverStaticKey = decrypt(serverHello.static)
			mixIntoKey(Curve.sharedKey(privateKey, serverStaticKey))

			const certificate = decrypt(serverHello.payload)
			verifyNoiseCertificateChain(certificate, serverStaticKey, certificateRoot)

			const encryptedKey = encrypt(noiseKey.public)
			mixIntoKey(Curve.sharedKey(noiseKey.private, serverHello.ephemeral))
			// The server can send transport data before the client-finish send callback runs.
			waitingForClientFinish = true
			return encryptedKey
		},
		encodeFrame: (data: Buffer | Uint8Array) => runNoise(() => Buffer.from(session.encodeFrameRaw(data))),
		/**
		 * @param onFrame - Callback with the signature `(frame: Uint8Array | BinaryNode) => void`.
		 * It receives raw bytes during the handshake and a decoded {@link BinaryNode} in transport mode.
		 */
		decodeFrame: (data: Buffer | Uint8Array, onFrame: OnNoiseFrame) =>
			decodeFrameMutex.runExclusive(async () => {
				runNoise(() => session.feedFrames(data))
				if (waitingForClientFinish) {
					pendingOnFrame = onFrame
					return
				}

				await drainFrames(onFrame)
			})
	}
}
