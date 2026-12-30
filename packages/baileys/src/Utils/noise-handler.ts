import { Boom } from '@hapi/boom'
import { NoiseSession } from 'baileys-core'
import { proto } from 'protococktail'
import { WA_CERT_DETAILS } from '../Defaults'
import type { KeyPair, NoiseCertificateRoot } from '../Types'
import type { BinaryNode } from '../WABinary'
import { decodeBinaryNode } from '../WABinary'
import { Curve } from './crypto'
import type { ILogger } from './logger'
import { makeMutex } from './make-mutex'
import { CLOSE_NOISE } from './noise-session-cleanup'
import { asBytes, FrameCodec, NodeNoiseTransport, shouldUseNodeNoiseTransport } from './noise-transport'
import { nativeX25519SharedKey, toX25519PrivateKey, toX25519PublicKey } from './x25519-native'

const IV_LENGTH = 12

/**
 * Kept for people who used it in tests.
 *
 * @param counter - the message counter
 * @returns the initialization vector
 */
export const __testOnly_ivForCounter = (counter: number): Uint8Array => {
	const iv = new Uint8Array(IV_LENGTH)
	new DataView(iv.buffer).setUint32(8, counter)
	return iv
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
 *
 * @param certChain - the certificates, as WhatsApp sent them
 * @param serverStaticKey - the server's key in this handshake
 * @param root - the root to trust; WhatsApp's by default
 * @throws `Boom` 400 if a check fails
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

const asBuffer = (data: Uint8Array) => Buffer.from(data.buffer, data.byteOffset, data.byteLength)

type OnNoiseFrame = (frame: Uint8Array | BinaryNode) => void

const sessionClosed = () => new Boom('Noise session closed', { statusCode: 400 })
const noiseError = (error: unknown) => (error instanceof Error ? error : new Error(String(error)))

const runNoise = <T>(operation: () => T): T => {
	try {
		return operation()
	} catch (error) {
		throw noiseError(error)
	}
}

type Session = NoiseSession & { finishInitWithKeys?: () => Uint8Array }

const requireSession = (session: Session | undefined) => {
	if (!session) throw sessionClosed()
	return session
}

/** Matches the core after it has handed over the transport keys. */
const handshakeFinished = (): never => {
	throw new Error('NoiseHandshake not initialized')
}

/**
 * Makes the encryption of the connection to WhatsApp.
 *
 * @param options - your key, the header, and the logger
 * @returns functions for the handshake, and to encrypt and decrypt frames
 */
export const makeNoiseHandler = ({
	keyPair: { private: privateKey, public: publicKey },
	NOISE_HEADER,
	logger,
	routingInfo,
	certificateRoot
}: {
	keyPair: KeyPair
	NOISE_HEADER: Uint8Array
	logger: ILogger
	routingInfo?: Buffer | undefined
	/** overrides WhatsApp's root for the server certificate check; only for test servers */
	certificateRoot?: NoiseCertificateRoot
}) => {
	logger = logger.child({ class: 'ns' })
	// baileys-core up to 0.6.1 can't hand over the keys
	let session: Session | undefined = runNoise(() => new NoiseSession(publicKey, NOISE_HEADER, routingInfo))
	let handshake: { privateKey: Uint8Array; certificateRoot?: NoiseCertificateRoot } | undefined = {
		privateKey,
		certificateRoot
	}
	/** splits the received bytes into frames when Node decrypts them; `undefined` when the core does both */
	let frameCodec = 'finishInitWithKeys' in session && shouldUseNodeNoiseTransport() ? new FrameCodec() : undefined
	/** encrypts and decrypts after the handshake; `undefined` until then, and when the core does it */
	let transport: NodeNoiseTransport | undefined
	let isFinished = false
	const { mutex: runExclusive } = makeMutex()
	let waitingForClientFinish = false
	let pendingOnFrame: OnNoiseFrame | undefined

	const authenticate = (data: Uint8Array) => {
		if (!transport) requireSession(session).authenticate(data)
	}

	const encrypt = (data: Uint8Array): Uint8Array =>
		transport ? transport.encrypt(data) : runNoise(() => requireSession(session).encrypt(data))
	const decrypt = (data: Uint8Array): Uint8Array =>
		transport ? transport.decrypt(data) : runNoise(() => requireSession(session).decrypt(data))
	const mixIntoKey = (data: Uint8Array) => {
		if (transport) handshakeFinished()
		return runNoise(() => requireSession(session).mixIntoKey(data))
	}

	const feedFrames = (data: Uint8Array) => {
		if (frameCodec) {
			// during the handshake a frame can wait for the next call, when the caller may have used its buffer again
			frameCodec.feed(isFinished ? data : Buffer.from(asBytes(data)))
		} else {
			runNoise(() => requireSession(session).feedFrames(data))
		}
	}

	/** Returns the next received frame. After the handshake it is decrypted. */
	const nextFrame = (): Uint8Array | undefined => {
		if (!frameCodec) {
			return runNoise(() => requireSession(session).nextFrameRaw())
		}

		const frame = frameCodec.nextFrame()
		if (!frame || !transport) {
			return frame && new Uint8Array(frame)
		}

		try {
			return transport.decrypt(frame)
		} finally {
			// the caller may use its buffer again while this frame is unpacked, or after an error
			frameCodec.detach()
		}
	}

	const drainFrames = async (onFrame: OnNoiseFrame) => {
		let rawFrame = nextFrame()
		while (rawFrame) {
			const frame = isFinished ? await decodeBinaryNode(asBuffer(rawFrame)) : rawFrame
			if (logger.level === 'trace') {
				logger.trace({ msg: frame instanceof Uint8Array ? undefined : frame.attrs.id }, 'recv frame')
			}

			onFrame(frame)
			rawFrame = nextFrame()
		}
	}

	const startTransport = () => {
		if (transport) handshakeFinished()
		const current = requireSession(session)
		if (frameCodec) {
			const state = runNoise(() => current.finishInitWithKeys!())
			try {
				transport = new NodeNoiseTransport(state.subarray(0, 32), state.subarray(32, 64), state.subarray(64))
			} finally {
				state.fill(0)
			}

			session = undefined
			current.free?.()
		} else {
			runNoise(() => current.finishInit())
		}

		handshake = undefined
		isFinished = true
	}

	const handler = {
		/** whether frames are encrypted now; `finishInit()` still delivers what came before that */
		get isReady() {
			return isFinished
		},
		encrypt,
		decrypt,
		authenticate,
		mixIntoKey,
		finishInit: () =>
			runExclusive(async () => {
				startTransport()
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

			if (!handshake) {
				if (isFinished) handshakeFinished()
				throw sessionClosed()
			}

			const { privateKey, certificateRoot } = handshake
			authenticate(serverHello.ephemeral)
			// Reuse the client ephemeral private key (ee, es) and server ephemeral public key (ee, se)
			// across the three Noise XX Diffie-Hellman steps.
			const ephemeralPrivKey = toX25519PrivateKey(privateKey)
			const serverEphemeralPubKey = ephemeralPrivKey ? toX25519PublicKey(serverHello.ephemeral) : undefined
			mixIntoKey(
				nativeX25519SharedKey(ephemeralPrivKey, serverEphemeralPubKey) ??
					Curve.sharedKey(privateKey, serverHello.ephemeral)
			)

			const serverStaticKey = decrypt(serverHello.static)
			const serverStaticPubKey = ephemeralPrivKey ? toX25519PublicKey(serverStaticKey) : undefined
			mixIntoKey(
				nativeX25519SharedKey(ephemeralPrivKey, serverStaticPubKey) ?? Curve.sharedKey(privateKey, serverStaticKey)
			)

			const certificate = decrypt(serverHello.payload)
			verifyNoiseCertificateChain(certificate, serverStaticKey, certificateRoot)

			const encryptedKey = encrypt(noiseKey.public)
			const noisePrivKey = serverEphemeralPubKey ? toX25519PrivateKey(noiseKey.private) : undefined
			mixIntoKey(
				nativeX25519SharedKey(noisePrivKey, serverEphemeralPubKey) ??
					Curve.sharedKey(noiseKey.private, serverHello.ephemeral)
			)
			// The server can send transport data before the client-finish send callback runs.
			waitingForClientFinish = true
			return encryptedKey
		},
		encodeFrame: (data: Buffer | Uint8Array) => {
			if (transport) return transport.encodeFrame(data)
			if (!session) throw sessionClosed()

			// Avoid allocating a runNoise callback for every outgoing frame on the WASM transport.
			try {
				return Buffer.from(session.encodeFrameRaw(data))
			} catch (error) {
				throw noiseError(error)
			}
		},
		/**
		 * @param onFrame - Callback with the signature `(frame: Uint8Array | BinaryNode) => void`.
		 * It receives raw bytes during the handshake and a decoded {@link BinaryNode} in transport mode.
		 */
		decodeFrame: (data: Buffer | Uint8Array, onFrame: OnNoiseFrame) =>
			runExclusive(async () => {
				feedFrames(data)
				if (waitingForClientFinish) {
					pendingOnFrame = onFrame
					return
				}

				await drainFrames(onFrame)
			})
	}

	// Drain the current chunk and queued frames first. End handlers can still need the writer.
	return Object.defineProperty(handler, CLOSE_NOISE, {
		value: (phase: 'drain' | 'release') => {
			if (!session && !transport) return
			return runExclusive(() => {
				if (phase === 'drain') return
				const current = session
				session = undefined
				transport = undefined
				frameCodec = undefined
				handshake = undefined
				pendingOnFrame = undefined
				current?.free?.()
			}).catch(err => logger.error({ err }, 'error releasing Noise session'))
		}
	})
}
