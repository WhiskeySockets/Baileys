import { Boom } from '@hapi/boom'
import { NoiseSession } from 'baileys-core'
import { proto } from 'protococktail'
import { WA_CERT_DETAILS } from '../Defaults'
import type { KeyPair, NoiseCertificateRoot } from '../Types'
import type { BinaryNode } from '../WABinary'
import { decodeBinaryNode } from '../WABinary'
import { Curve } from './crypto'
import type { ILogger } from './logger'
import { RELEASE_NOISE_SESSION } from './noise-session-cleanup'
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

const runNoise = <T>(operation: () => T): T => {
	try {
		return operation()
	} catch (error) {
		throw error instanceof Error ? error : new Error(String(error))
	}
}

type NoiseSessionWithHandover = NoiseSession & { finishInitWithKeys?: () => Uint8Array }

type HandshakeState = {
	session: NoiseSessionWithHandover
	privateKey?: Uint8Array
	certificateRoot?: NoiseCertificateRoot
}

class NoiseHandler {
	private handshake: HandshakeState | undefined
	/** splits the received bytes into frames when Node decrypts them; `undefined` when the core does both */
	private readonly frameCodec: FrameCodec | undefined
	/** encrypts and decrypts after the handshake; `undefined` until then, and when the core does it */
	private transport: NodeNoiseTransport | undefined
	private isFinished = false
	private decodeTail: Promise<void> | undefined
	private waitingForClientFinish = false
	private pendingOnFrame: OnNoiseFrame | undefined
	private readonly logger: ILogger

	constructor(
		privateKey: Uint8Array,
		publicKey: Uint8Array,
		NOISE_HEADER: Uint8Array,
		logger: ILogger,
		routingInfo: Buffer | undefined,
		certificateRoot: NoiseCertificateRoot | undefined
	) {
		this.logger = logger.child({ class: 'ns' })
		// baileys-core up to 0.6.1 can't hand over the keys
		const session: NoiseSessionWithHandover = runNoise(() => new NoiseSession(publicKey, NOISE_HEADER, routingInfo))
		this.handshake = { session, privateKey, certificateRoot }
		this.frameCodec = 'finishInitWithKeys' in session && shouldUseNodeNoiseTransport() ? new FrameCodec() : undefined
	}

	/** whether frames are encrypted now; `finishInit()` still delivers what came before that */
	get isReady() {
		return this.isFinished
	}

	private requireSession(): NoiseSessionWithHandover {
		const session = this.handshake?.session
		if (!session) {
			throw new Boom('Noise session closed', { statusCode: 400 })
		}

		return session
	}

	private releaseSessionNow() {
		const current = this.handshake?.session
		if (!current) {
			return
		}

		this.handshake = undefined
		current.free?.()
	}

	private runDecodeExclusive<T>(work: () => Promise<T> | T): Promise<T> {
		const prev = this.decodeTail
		let release!: () => void
		const next = new Promise<void>(resolve => {
			release = resolve
		})
		this.decodeTail = next
		const run = async () => {
			if (prev) await prev
			try {
				return await work()
			} finally {
				if (this.decodeTail === next) {
					this.decodeTail = undefined
				}

				release()
			}
		}

		return run()
	}

	[RELEASE_NOISE_SESSION]() {
		// A frame callback can close the connection while this chunk and later chunks are still draining.
		if (this.handshake) {
			void this.runDecodeExclusive(() => this.releaseSessionNow()).catch(err =>
				this.logger.error({ err }, 'error releasing Noise session')
			)
		}
	}

	authenticate(data: Uint8Array) {
		return this.requireSession().authenticate(data)
	}

	encrypt(data: Uint8Array): Uint8Array {
		return this.transport ? this.transport.encrypt(data) : runNoise(() => this.requireSession().encrypt(data))
	}

	decrypt(data: Uint8Array): Uint8Array {
		return this.transport ? this.transport.decrypt(data) : runNoise(() => this.requireSession().decrypt(data))
	}

	mixIntoKey(data: Uint8Array) {
		return runNoise(() => this.requireSession().mixIntoKey(data))
	}

	private feedFrames(data: Uint8Array) {
		if (this.frameCodec) {
			// during the handshake a frame can wait for the next call, when the caller may have used its buffer again
			this.frameCodec.feed(this.isFinished ? data : Buffer.from(asBytes(data)))
		} else {
			runNoise(() => this.requireSession().feedFrames(data))
		}
	}

	/** Returns the next received frame. After the handshake it is decrypted. */
	private nextFrame(): Uint8Array | undefined {
		if (!this.frameCodec) {
			return runNoise(() => this.requireSession().nextFrameRaw())
		}

		const frame = this.frameCodec.nextFrame()
		if (!frame || !this.transport) {
			return frame && new Uint8Array(frame)
		}

		try {
			return this.transport.decrypt(frame)
		} finally {
			// the caller may use its buffer again while this frame is unpacked, or after an error
			this.frameCodec.detach()
		}
	}

	private async drainFrames(onFrame: OnNoiseFrame) {
		let rawFrame = this.nextFrame()
		while (rawFrame) {
			const frame = this.isFinished ? await decodeBinaryNode(asBuffer(rawFrame)) : rawFrame
			if (this.logger.level === 'trace') {
				this.logger.trace({ msg: frame instanceof Uint8Array ? undefined : frame.attrs.id }, 'recv frame')
			}

			onFrame(frame)
			rawFrame = this.nextFrame()
		}
	}

	private startTransport() {
		const session = this.requireSession()
		if (this.frameCodec) {
			const state = runNoise(() => session.finishInitWithKeys!())
			try {
				this.transport = new NodeNoiseTransport(state.subarray(0, 32), state.subarray(32, 64), state.subarray(64))
			} finally {
				state.fill(0)
			}

			this.releaseSessionNow()
		} else {
			runNoise(() => session.finishInit())
			if (this.handshake) {
				this.handshake.privateKey = undefined
				this.handshake.certificateRoot = undefined
			}
		}

		this.isFinished = true
	}

	finishInit() {
		return this.runDecodeExclusive(async () => {
			this.startTransport()
			this.waitingForClientFinish = false
			this.logger.trace('Noise handler transitioned to Transport state')
			const onFrame = this.pendingOnFrame
			this.pendingOnFrame = undefined
			if (onFrame) await this.drainFrames(onFrame)
		})
	}

	processHandshake({ serverHello }: proto.HandshakeMessage, noiseKey: KeyPair) {
		const handshake = this.handshake
		const privateKey = handshake?.privateKey
		if (!privateKey) {
			throw new Boom('Noise session closed', { statusCode: 400 })
		}

		if (!serverHello?.ephemeral?.length || !serverHello.static?.length || !serverHello.payload?.length) {
			throw new Boom('invalid noise server hello', { statusCode: 400 })
		}

		this.authenticate(serverHello.ephemeral)
		// Reuse the client ephemeral private key (ee, es) and server ephemeral public key (ee, se)
		// across the three Noise XX Diffie-Hellman steps.
		const ephemeralPrivKey = toX25519PrivateKey(privateKey)
		const serverEphemeralPubKey = ephemeralPrivKey ? toX25519PublicKey(serverHello.ephemeral) : undefined
		this.mixIntoKey(
			nativeX25519SharedKey(ephemeralPrivKey, serverEphemeralPubKey) ??
				Curve.sharedKey(privateKey, serverHello.ephemeral)
		)

		const serverStaticKey = this.decrypt(serverHello.static)
		const serverStaticPubKey = ephemeralPrivKey ? toX25519PublicKey(serverStaticKey) : undefined
		this.mixIntoKey(
			nativeX25519SharedKey(ephemeralPrivKey, serverStaticPubKey) ?? Curve.sharedKey(privateKey, serverStaticKey)
		)

		const certificate = this.decrypt(serverHello.payload)
		verifyNoiseCertificateChain(certificate, serverStaticKey, handshake.certificateRoot)

		const encryptedKey = this.encrypt(noiseKey.public)
		const noisePrivKey = serverEphemeralPubKey ? toX25519PrivateKey(noiseKey.private) : undefined
		this.mixIntoKey(
			nativeX25519SharedKey(noisePrivKey, serverEphemeralPubKey) ??
				Curve.sharedKey(noiseKey.private, serverHello.ephemeral)
		)
		// The server can send transport data before the client-finish send callback runs.
		this.waitingForClientFinish = true
		return encryptedKey
	}

	encodeFrame(data: Buffer | Uint8Array) {
		return this.transport
			? this.transport.encodeFrame(data)
			: runNoise(() => Buffer.from(this.requireSession().encodeFrameRaw(data)))
	}

	private decodeFrameImpl(data: Buffer | Uint8Array, onFrame: OnNoiseFrame) {
		return this.runDecodeExclusive(async () => {
			this.feedFrames(data)
			if (this.waitingForClientFinish) {
				this.pendingOnFrame = onFrame
				return
			}

			await this.drainFrames(onFrame)
		})
	}

	/**
	 * @param onFrame - Callback with the signature `(frame: Uint8Array | BinaryNode) => void`.
	 * It receives raw bytes during the handshake and a decoded {@link BinaryNode} in transport mode.
	 */
	get decodeFrame(): (data: Buffer | Uint8Array, onFrame: OnNoiseFrame) => Promise<void> {
		const bound = this.decodeFrameImpl.bind(this)
		Object.defineProperty(this, 'decodeFrame', { value: bound, writable: true, enumerable: true, configurable: true })
		return bound
	}

	set decodeFrame(value: (data: Buffer | Uint8Array, onFrame: OnNoiseFrame) => Promise<void>) {
		Object.defineProperty(this, 'decodeFrame', { value, writable: true, enumerable: true, configurable: true })
	}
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
}): {
	/** Whether frames are encrypted now; `finishInit()` still delivers what came before that. */
	readonly isReady: boolean
	/** Encrypts `data` with the current Noise key. */
	encrypt: (data: Uint8Array) => Uint8Array
	/** Decrypts `data` with the current Noise key. */
	decrypt: (data: Uint8Array) => Uint8Array
	/** Mixes `data` into the Noise handshake hash. */
	authenticate: (data: Uint8Array) => void
	/** Mixes `data` into the Noise chaining key. */
	mixIntoKey: (data: Uint8Array) => void
	/** Transitions the handler from handshake to transport mode and drains buffered frames. */
	finishInit: () => Promise<void>
	/** Processes the server Noise hello and returns the encrypted client static key. */
	processHandshake: (handshake: proto.HandshakeMessage, noiseKey: KeyPair) => Uint8Array
	/** Encrypts (after handshake) and frames `data` for the WebSocket wire. */
	encodeFrame: (data: Buffer | Uint8Array) => Buffer
	/**
	 * Decodes and decrypts incoming wire frames, invoking `onFrame` for each frame.
	 *
	 * @param onFrame - Callback with the signature `(frame: Uint8Array | BinaryNode) => void`.
	 * It receives raw bytes during the handshake and a decoded {@link BinaryNode} in transport mode.
	 */
	decodeFrame: (data: Buffer | Uint8Array, onFrame: OnNoiseFrame) => Promise<void>
} => new NoiseHandler(privateKey, publicKey, NOISE_HEADER, logger, routingInfo, certificateRoot)
