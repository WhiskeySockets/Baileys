import { jest } from '@jest/globals'
import { ml_kem512 } from '@noble/post-quantum/ml-kem.js'
import { hkdfSync } from 'crypto'
import { proto } from 'protococktail'
import {
	NOISE_IK_MODE,
	NOISE_IKKEM_FS_MODE,
	NOISE_WA_HEADER,
	NOISE_XXFALLBACK_MODE,
	NOISE_XXKEM_FS_FALLBACK_MODE,
	NOISE_XXKEM_FS_MODE
} from '../../Defaults'
import type { KeyPair } from '../../Types'
import { aesDecryptGCM, aesEncryptGCM, Curve, sha256 } from '../../Utils/crypto'
import {
	decodePQIKServerCiphertextTLV,
	encodePQIKClientCiphertextTLV,
	encodePQIKClientEphemeralTLV,
	makeNoiseHandler,
	MLKEM512_CIPHERTEXT_LEN,
	MLKEM512_PUBLIC_KEY_LEN,
	parsePQServerHelloPayload,
	PQ_SERVER_HELLO_TLV_PREFIX_LEN
} from '../../Utils/noise-handler'

const createMockLogger = () => ({
	child: jest.fn().mockReturnThis(),
	trace: jest.fn(),
	debug: jest.fn(),
	info: jest.fn(),
	warn: jest.fn(),
	error: jest.fn(),
	fatal: jest.fn(),
	level: 'silent'
})

const makeCertChain = (root: KeyPair, serverStaticPub: Uint8Array): Uint8Array => {
	const intermediate = Curve.generateKeyPair()
	const interDetails = proto.CertChain.NoiseCertificate.Details.encode({
		serial: 1,
		issuerSerial: 0,
		key: intermediate.public
	}).finish()
	const interSig = Curve.sign(root.private, interDetails)

	const leafDetails = proto.CertChain.NoiseCertificate.Details.encode({
		serial: 2,
		issuerSerial: 1,
		key: serverStaticPub
	}).finish()
	const leafSig = Curve.sign(intermediate.private, leafDetails)

	return proto.CertChain.encode({
		intermediate: { details: interDetails, signature: interSig },
		leaf: { details: leafDetails, signature: leafSig }
	}).finish()
}

const encodePQServerHelloPayload = (mlkemPub: Uint8Array, certChain: Uint8Array): Uint8Array => {
	const name = Buffer.from('MLKEM512', 'ascii')
	const out = new Uint8Array(PQ_SERVER_HELLO_TLV_PREFIX_LEN + certChain.length)
	out[0] = 0x01
	out[1] = 0x00
	out[2] = name.length
	out.set(name, 3)
	const pkOffset = 3 + name.length
	out[pkOffset] = 0x02
	out[pkOffset + 1] = (MLKEM512_PUBLIC_KEY_LEN >> 8) & 0xff
	out[pkOffset + 2] = MLKEM512_PUBLIC_KEY_LEN & 0xff
	out.set(mlkemPub, pkOffset + 3)
	out.set(certChain, PQ_SERVER_HELLO_TLV_PREFIX_LEN)
	return out
}

class TestNoiseState {
	hash: Buffer
	salt: Buffer
	key: Buffer
	counter = 0

	constructor(pattern: string, prologue: Uint8Array) {
		const nameBytes = Buffer.from(pattern, 'utf8')
		if (nameBytes.length <= 32) {
			this.hash = Buffer.alloc(32)
			nameBytes.copy(this.hash)
		} else {
			this.hash = sha256(nameBytes)
		}

		this.salt = Buffer.from(this.hash)
		this.key = Buffer.from(this.hash)
		this.mixHash(prologue)
	}

	mixHash(data: Uint8Array) {
		this.hash = sha256(Buffer.concat([this.hash, Buffer.from(data)]))
	}

	mixKey(ikm: Uint8Array) {
		const out = Buffer.from(hkdfSync('sha256', ikm, this.salt, Buffer.alloc(0), 64))
		this.salt = out.subarray(0, 32)
		this.key = out.subarray(32, 64)
		this.counter = 0
	}

	private iv(n: number): Uint8Array {
		const buf = new Uint8Array(12)
		new DataView(buf.buffer).setUint32(8, n)
		return buf
	}

	encrypt(pt: Uint8Array): Buffer {
		const ct = aesEncryptGCM(pt, this.key, this.iv(this.counter++), this.hash)
		this.mixHash(ct)
		return ct
	}

	decrypt(ct: Uint8Array): Buffer {
		const pt = aesDecryptGCM(ct, this.key, this.iv(this.counter++), this.hash)
		this.mixHash(ct)
		return pt
	}

	split(): { serverWrite: Buffer; serverRead: Buffer } {
		const out = Buffer.from(hkdfSync('sha256', Buffer.alloc(0), this.salt, Buffer.alloc(0), 64))
		// clientWrite = out[0..32], clientRead = out[32..64]
		return { serverWrite: out.subarray(32, 64), serverRead: out.subarray(0, 32) }
	}
}

class TestServer {
	readonly staticKP: KeyPair
	readonly kemKP: { publicKey: Uint8Array; secretKey: Uint8Array }
	readonly certChain: Uint8Array

	constructor(root: KeyPair) {
		this.staticKP = Curve.generateKeyPair()
		this.kemKP = ml_kem512.keygen()
		this.certChain = makeCertChain(root, this.staticKP.public)
	}

	respondXX(pattern: string, clientHelloMsg: proto.IHandshakeMessage, pq: boolean) {
		const ce = clientHelloMsg.clientHello!.ephemeral!
		const se = Curve.generateKeyPair()
		const ns = new TestNoiseState(pattern, NOISE_WA_HEADER)
		ns.mixHash(ce)
		ns.mixHash(se.public)
		ns.mixKey(Curve.sharedKey(se.private, ce))
		const encStatic = ns.encrypt(this.staticKP.public)
		ns.mixKey(Curve.sharedKey(this.staticKP.private, ce))
		const payloadPT = pq ? encodePQServerHelloPayload(this.kemKP.publicKey, this.certChain) : this.certChain
		const encPayload = ns.encrypt(payloadPT)
		const serverHello = proto.HandshakeMessage.fromObject({
			serverHello: { ephemeral: se.public, static: encStatic, payload: encPayload }
		})
		return { serverHello, ns, se }
	}

	finishXX(ns: TestNoiseState, se: KeyPair, clientFinishMsg: proto.IHandshakeMessage, pq: boolean) {
		const cf = clientFinishMsg.clientFinish!
		if (pq) {
			const ct = cf.extendedCiphertext!
			const ss = ml_kem512.decapsulate(ct, this.kemKP.secretKey)
			ns.mixHash(ct)
			ns.mixKey(ss)
		}

		const cs = ns.decrypt(cf.static!)
		ns.mixKey(Curve.sharedKey(se.private, cs))
		const payload = ns.decrypt(cf.payload!)
		const keys = ns.split()
		return { ...keys, clientStatic: cs, payload }
	}

	respondIKKemFS(clientHelloMsg: proto.IHandshakeMessage) {
		const ch = clientHelloMsg.clientHello!
		const ns = new TestNoiseState(NOISE_IKKEM_FS_MODE, NOISE_WA_HEADER)
		ns.mixHash(this.staticKP.public)
		ns.mixHash(ch.ephemeral!)
		const ct1 = ch.extendedCiphertext!.subarray(3)
		const ss1 = ml_kem512.decapsulate(ct1, this.kemKP.secretKey)
		ns.mixHash(ct1)
		ns.mixKey(ss1)
		const ephPayload = ch.extendedEphemeral!.subarray(3)
		ns.mixHash(ephPayload)
		ns.mixKey(Curve.sharedKey(this.staticKP.private, ch.ephemeral!))
		const combined = ns.decrypt(ch.payload!)
		const cs = combined.subarray(0, 32)
		const payload = combined.subarray(32)
		ns.mixKey(Curve.sharedKey(this.staticKP.private, cs))

		const se = Curve.generateKeyPair()
		ns.mixHash(se.public)
		const { cipherText: ct2, sharedSecret: ss2 } = ml_kem512.encapsulate(ephPayload.subarray(2))
		ns.mixHash(ct2)
		ns.mixKey(ss2)
		ns.mixKey(Curve.sharedKey(se.private, ch.ephemeral!))
		ns.mixKey(Curve.sharedKey(se.private, cs))
		const encSP = ns.encrypt(Buffer.alloc(0))
		const ct2TLV = new Uint8Array(3 + MLKEM512_CIPHERTEXT_LEN)
		ct2TLV[0] = 0x04
		ct2TLV[1] = (MLKEM512_CIPHERTEXT_LEN >> 8) & 0xff
		ct2TLV[2] = MLKEM512_CIPHERTEXT_LEN & 0xff
		ct2TLV.set(ct2, 3)

		const serverHello = proto.HandshakeMessage.fromObject({
			serverHello: { ephemeral: se.public, payload: encSP, extendedCiphertext: ct2TLV }
		})
		return { serverHello, ...ns.split(), payload }
	}

	respondIK(clientHelloMsg: proto.IHandshakeMessage) {
		const ch = clientHelloMsg.clientHello!
		const ns = new TestNoiseState(NOISE_IK_MODE, NOISE_WA_HEADER)
		ns.mixHash(this.staticKP.public)
		ns.mixHash(ch.ephemeral!)
		ns.mixKey(Curve.sharedKey(this.staticKP.private, ch.ephemeral!))
		const cs = ns.decrypt(ch.static!)
		ns.mixKey(Curve.sharedKey(this.staticKP.private, cs))
		const payload = ns.decrypt(ch.payload!)

		const se = Curve.generateKeyPair()
		ns.mixHash(se.public)
		ns.mixKey(Curve.sharedKey(se.private, ch.ephemeral!))
		ns.mixKey(Curve.sharedKey(se.private, cs))
		const encSP = ns.encrypt(Buffer.alloc(0))
		const serverHello = proto.HandshakeMessage.fromObject({
			serverHello: { ephemeral: se.public, payload: encSP }
		})
		return { serverHello, ...ns.split(), payload }
	}
}

const verifyTransportKeys = (handler: ReturnType<typeof makeNoiseHandler>, serverWrite: Buffer, serverRead: Buffer) => {
	const iv0 = new Uint8Array(12)
	const c2sPlain = Buffer.from('hello from baileys pq client')
	const c2sCipher = handler.encrypt(c2sPlain)
	expect(aesDecryptGCM(c2sCipher, serverRead, iv0, Buffer.alloc(0))).toEqual(c2sPlain)

	const s2cPlain = Buffer.from('hello from pq server')
	const s2cCipher = aesEncryptGCM(s2cPlain, serverWrite, iv0, Buffer.alloc(0))
	expect(Buffer.from(handler.decrypt(s2cCipher))).toEqual(s2cPlain)
}

describe('PQ Noise & XXfallback', () => {
	const root = Curve.generateKeyPair()
	const rootConfig = { publicKey: root.public, serial: 0 }

	it('parses and validates PQ TLV prefixes and rejects malformed inputs', () => {
		const { publicKey } = ml_kem512.keygen()
		const fakeCert = Uint8Array.from([0x0a, 0x02, 0x11, 0x22])
		const payload = encodePQServerHelloPayload(publicKey, fakeCert)

		const parsed = parsePQServerHelloPayload(payload)
		expect(Buffer.from(parsed.mlkem512PublicKey)).toEqual(Buffer.from(publicKey))
		expect(Buffer.from(parsed.certChain)).toEqual(Buffer.from(fakeCert))

		expect(() => parsePQServerHelloPayload(new Uint8Array(PQ_SERVER_HELLO_TLV_PREFIX_LEN))).toThrow()
		const badTag = new Uint8Array(payload)
		badTag[0] = 0x0a
		expect(() => parsePQServerHelloPayload(badTag)).toThrow()

		const ct = new Uint8Array(MLKEM512_CIPHERTEXT_LEN).fill(0x55)
		const clientCtTlv = encodePQIKClientCiphertextTLV(ct)
		expect(clientCtTlv[0]).toBe(0x01)
		expect(clientCtTlv.length).toBe(771)

		const ephPayload = new Uint8Array(2 + MLKEM512_PUBLIC_KEY_LEN)
		ephPayload[0] = 0x11
		ephPayload[1] = 0x00
		const ephTlv = encodePQIKClientEphemeralTLV(ephPayload)
		expect(ephTlv[0]).toBe(0x03)
		expect(ephTlv.length).toBe(805)

		const serverCtTlv = new Uint8Array(771)
		serverCtTlv[0] = 0x04
		serverCtTlv[1] = 0x03
		serverCtTlv[2] = 0x00
		serverCtTlv.set(ct, 3)
		expect(Buffer.from(decodePQIKServerCiphertextTLV(serverCtTlv))).toEqual(Buffer.from(ct))
		serverCtTlv[0] = 0x01
		expect(() => decodePQIKServerCiphertextTLV(serverCtTlv)).toThrow()
	})

	it('completes XXkem-FS handshake and derives matching transport keys', async () => {
		const server = new TestServer(root)
		const clientNoiseKey = Curve.generateKeyPair()
		const clientPayload = Buffer.from('baileys-xxkem-fs-payload')

		const handler = makeNoiseHandler({
			keyPair: Curve.generateKeyPair(),
			NOISE_HEADER: NOISE_WA_HEADER,
			logger: createMockLogger() as any,
			certificateRoot: rootConfig,
			mode: 'pq'
		})

		const ch = handler.buildClientHello(clientNoiseKey, clientPayload)
		expect(ch.clientHello?.pqMode).toBe(proto.HandshakeMessage.HandshakePqMode.XXKEM_FS)

		const { serverHello, ns, se } = server.respondXX(NOISE_XXKEM_FS_MODE, ch, true)
		const { clientFinish, serverNoiseKeys } = handler.processServerHello(serverHello, clientNoiseKey, clientPayload)
		expect(clientFinish?.clientFinish?.extendedCiphertext?.length).toBe(MLKEM512_CIPHERTEXT_LEN)
		expect(Buffer.from(serverNoiseKeys!.staticKey)).toEqual(Buffer.from(server.staticKP.public))
		expect(Buffer.from(serverNoiseKeys!.mlkem512PublicKey!)).toEqual(Buffer.from(server.kemKP.publicKey))

		const serverRes = server.finishXX(ns, se, clientFinish!, true)
		expect(serverRes.payload).toEqual(clientPayload)

		await handler.finishInit()
		verifyTransportKeys(handler, serverRes.serverWrite, serverRes.serverRead)
	})

	it('completes IKkem-FS 0-RTT resume and derives matching transport keys', async () => {
		const server = new TestServer(root)
		const clientNoiseKey = Curve.generateKeyPair()
		const clientPayload = Buffer.from('baileys-ikkem-fs-0rtt')

		const handler = makeNoiseHandler({
			keyPair: Curve.generateKeyPair(),
			NOISE_HEADER: NOISE_WA_HEADER,
			logger: createMockLogger() as any,
			certificateRoot: rootConfig,
			mode: 'pq',
			serverNoiseKeys: {
				staticKey: server.staticKP.public,
				mlkem512PublicKey: server.kemKP.publicKey
			}
		})

		const ch = handler.buildClientHello(clientNoiseKey, clientPayload)
		expect(ch.clientHello?.pqMode).toBe(proto.HandshakeMessage.HandshakePqMode.IKKEM_FS)
		expect(ch.clientHello?.static).toBeUndefined()
		expect(ch.clientHello?.extendedCiphertext?.length).toBe(771)
		expect(ch.clientHello?.extendedEphemeral?.length).toBe(805)

		const serverRes = server.respondIKKemFS(ch)
		expect(serverRes.payload).toEqual(clientPayload)

		const { clientFinish } = handler.processServerHello(serverRes.serverHello, clientNoiseKey, clientPayload)
		expect(clientFinish).toBeUndefined()

		await handler.finishInit()
		verifyTransportKeys(handler, serverRes.serverWrite, serverRes.serverRead)
	})

	it('falls back from IKkem-FS to XXkem-FSfallback on rotated keys', async () => {
		const staleServer = new TestServer(root)
		const currentServer = new TestServer(root)
		const clientNoiseKey = Curve.generateKeyPair()
		const clientPayload = Buffer.from('baileys-pq-fallback')

		const handler = makeNoiseHandler({
			keyPair: Curve.generateKeyPair(),
			NOISE_HEADER: NOISE_WA_HEADER,
			logger: createMockLogger() as any,
			certificateRoot: rootConfig,
			mode: 'pq',
			serverNoiseKeys: {
				staticKey: staleServer.staticKP.public,
				mlkem512PublicKey: staleServer.kemKP.publicKey
			}
		})

		const ch = handler.buildClientHello(clientNoiseKey, clientPayload)
		expect(() => currentServer.respondIKKemFS(ch)).toThrow()

		const { serverHello, ns, se } = currentServer.respondXX(NOISE_XXKEM_FS_FALLBACK_MODE, ch, true)
		const { clientFinish, serverNoiseKeys } = handler.processServerHello(serverHello, clientNoiseKey, clientPayload)
		expect(clientFinish).toBeDefined()
		expect(Buffer.from(serverNoiseKeys!.staticKey)).toEqual(Buffer.from(currentServer.staticKP.public))
		expect(Buffer.from(serverNoiseKeys!.mlkem512PublicKey!)).toEqual(Buffer.from(currentServer.kemKP.publicKey))

		const serverRes = currentServer.finishXX(ns, se, clientFinish!, true)
		expect(serverRes.payload).toEqual(clientPayload)

		await handler.finishInit()
		verifyTransportKeys(handler, serverRes.serverWrite, serverRes.serverRead)
	})

	it('completes classical IK and falls back to XXfallback on rotated static key', async () => {
		const server = new TestServer(root)
		const staleServer = new TestServer(root)
		const clientNoiseKey = Curve.generateKeyPair()
		const clientPayload = Buffer.from('baileys-classical-ik')

		// 1. Accepted IK
		const ikHandler = makeNoiseHandler({
			keyPair: Curve.generateKeyPair(),
			NOISE_HEADER: NOISE_WA_HEADER,
			logger: createMockLogger() as any,
			certificateRoot: rootConfig,
			mode: 'classical',
			serverNoiseKeys: { staticKey: server.staticKP.public }
		})
		const ikCH = ikHandler.buildClientHello(clientNoiseKey, clientPayload)
		const ikRes = server.respondIK(ikCH)
		expect(ikRes.payload).toEqual(clientPayload)
		const ikOut = ikHandler.processServerHello(ikRes.serverHello, clientNoiseKey, clientPayload)
		expect(ikOut.clientFinish).toBeUndefined()
		await ikHandler.finishInit()
		verifyTransportKeys(ikHandler, ikRes.serverWrite, ikRes.serverRead)

		// 2. Rejected IK -> XXfallback
		const fbHandler = makeNoiseHandler({
			keyPair: Curve.generateKeyPair(),
			NOISE_HEADER: NOISE_WA_HEADER,
			logger: createMockLogger() as any,
			certificateRoot: rootConfig,
			mode: 'classical',
			serverNoiseKeys: { staticKey: staleServer.staticKP.public }
		})
		const fbCH = fbHandler.buildClientHello(clientNoiseKey, clientPayload)
		expect(() => server.respondIK(fbCH)).toThrow()
		const { serverHello, ns, se } = server.respondXX(NOISE_XXFALLBACK_MODE, fbCH, false)
		const fbOut = fbHandler.processServerHello(serverHello, clientNoiseKey, clientPayload)
		expect(fbOut.clientFinish).toBeDefined()
		expect(Buffer.from(fbOut.serverNoiseKeys!.staticKey)).toEqual(Buffer.from(server.staticKP.public))
		const fbRes = server.finishXX(ns, se, fbOut.clientFinish!, false)
		expect(fbRes.payload).toEqual(clientPayload)
		await fbHandler.finishInit()
		verifyTransportKeys(fbHandler, fbRes.serverWrite, fbRes.serverRead)
	})
})
