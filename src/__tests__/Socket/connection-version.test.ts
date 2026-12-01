import { jest } from '@jest/globals'
import type { AddressInfo } from 'net'
import P from 'pino'
import { type WebSocket, WebSocketServer } from 'ws'
import { proto } from '../../../WAProto/index.js'
import { DEFAULT_CONNECTION_CONFIG, NOISE_WA_HEADER } from '../../Defaults'
import makeWASocket from '../../Socket'
import type { UserFacingSocketConfig } from '../../Types'
import { Curve } from '../../Utils/crypto'
import { makeNoiseHandler } from '../../Utils/noise-handler'
import { makeSession } from '../TestUtils/session'

const logger = P({ level: 'silent' })

const LIVE_REVISION = 1056616254

const frame = (data: Uint8Array) => {
	const out = Buffer.alloc(3 + data.byteLength)
	out.writeUIntBE(data.byteLength, 0, 3)
	out.set(data, 3)
	return out
}

const unframe = (data: Buffer) => data.subarray(3, 3 + data.readUIntBE(0, 3))

/**
 * Plays the server side of the Noise XX handshake far enough to decrypt the client payload.
 * The server certificate is not signed by WhatsApp, so certificate verification is stubbed.
 */
const readClientPayload = (ws: WebSocket) =>
	new Promise<proto.ClientPayload>((resolve, reject) => {
		const serverEphemeral = Curve.generateKeyPair()
		const serverStatic = Curve.generateKeyPair()
		let noise: ReturnType<typeof makeNoiseHandler> | undefined

		ws.once('close', () => reject(new Error('client closed before sending its payload')))
		ws.once('error', reject)
		ws.on('message', (data: Buffer) => {
			try {
				if (!noise) {
					const { clientHello } = proto.HandshakeMessage.decode(unframe(data.subarray(NOISE_WA_HEADER.length)))
					const clientEphemeral = clientHello!.ephemeral!
					noise = makeNoiseHandler({
						keyPair: { public: clientEphemeral, private: new Uint8Array(32) },
						NOISE_HEADER: NOISE_WA_HEADER,
						logger
					})
					noise.authenticate(serverEphemeral.public)
					noise.mixIntoKey(Curve.sharedKey(serverEphemeral.private, clientEphemeral))
					const staticEnc = noise.encrypt(serverStatic.public)
					noise.mixIntoKey(Curve.sharedKey(serverStatic.private, clientEphemeral))
					const certChain = proto.CertChain.encode({
						leaf: { details: new Uint8Array([1]), signature: new Uint8Array([1]) },
						intermediate: {
							details: proto.CertChain.NoiseCertificate.Details.encode({
								issuerSerial: 0,
								key: serverStatic.public
							}).finish(),
							signature: new Uint8Array([1])
						}
					}).finish()
					const serverHello = {
						ephemeral: serverEphemeral.public,
						static: staticEnc,
						payload: noise.encrypt(certChain)
					}
					ws.send(frame(proto.HandshakeMessage.encode({ serverHello }).finish()))
					return
				}

				const { clientFinish } = proto.HandshakeMessage.decode(unframe(data))
				const clientStatic = noise.decrypt(clientFinish!.static!)
				noise.mixIntoKey(Curve.sharedKey(serverEphemeral.private, clientStatic))
				resolve(proto.ClientPayload.decode(noise.decrypt(clientFinish!.payload!)))
			} catch (err) {
				reject(err)
			}
		})
	})

/** connects a socket to a local server and returns the client payload it sends */
const connect = async (config: Partial<UserFacingSocketConfig>) => {
	const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
	await new Promise(resolve => server.once('listening', resolve))
	const payload = new Promise<proto.ClientPayload>(resolve =>
		server.once('connection', ws => resolve(readClientPayload(ws)))
	)

	const { state, clear } = await makeSession()
	const sock = makeWASocket({
		...config,
		auth: state,
		logger,
		// the socket leaves its pending handshake timer running after end(), keep it short
		connectTimeoutMs: 500,
		waWebSocketUrl: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`
	})

	try {
		return await payload
	} finally {
		await sock.end(undefined)
		await new Promise(resolve => server.close(resolve))
		await clear()
	}
}

describe('connection version', () => {
	let fetchSpy: jest.SpiedFunction<typeof fetch>
	let verifySpy: jest.SpiedFunction<typeof Curve.verify>

	beforeEach(() => {
		fetchSpy = jest
			.spyOn(globalThis, 'fetch')
			.mockImplementation(async () => new Response(`"client_revision":${LIVE_REVISION}`))
		verifySpy = jest.spyOn(Curve, 'verify').mockReturnValue(true)
	})

	afterEach(() => {
		fetchSpy.mockRestore()
		verifySpy.mockRestore()
	})

	it('announces the live web.whatsapp.com revision when no version is configured', async () => {
		const payload = await connect({})

		expect(fetchSpy.mock.calls.map(([url]) => String(url))).toEqual(['https://web.whatsapp.com/sw.js'])
		expect(payload.userAgent?.appVersion).toMatchObject({ primary: 2, secondary: 3000, tertiary: LIVE_REVISION })
	})

	it('announces the bundled version when the live revision cannot be fetched', async () => {
		fetchSpy.mockRejectedValue(new TypeError('fetch failed'))

		const payload = await connect({})

		const [primary, secondary, tertiary] = DEFAULT_CONNECTION_CONFIG.version
		expect(payload.userAgent?.appVersion).toMatchObject({ primary, secondary, tertiary })
	})

	it('announces an explicitly configured version without fetching', async () => {
		const payload = await connect({ version: [2, 3000, 1] })

		expect(fetchSpy).not.toHaveBeenCalled()
		expect(payload.userAgent?.appVersion).toMatchObject({ primary: 2, secondary: 3000, tertiary: 1 })
	})
})
