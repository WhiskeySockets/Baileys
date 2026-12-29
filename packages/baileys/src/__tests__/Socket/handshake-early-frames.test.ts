import { jest } from '@jest/globals'
import P from 'pino'
import { proto } from '../../../WAProto/index.js'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { BinaryNode } from '../../WABinary'

/** reports the write of the login only after the server has answered it */
class FakeSocketClient extends AbstractSocketClient {
	open = false
	sent: Uint8Array[] = []
	get isOpen() {
		return this.open
	}
	get isClosed() {
		return !this.open
	}
	get isClosing() {
		return false
	}
	get isConnecting() {
		return false
	}
	connect() {
		this.open = true
		queueMicrotask(() => this.emit('open'))
	}
	async close() {
		this.open = false
	}
	send(data: Uint8Array | string, cb?: (err?: Error) => void) {
		this.sent.push(data as Uint8Array)
		if (this.sent.length === 1) {
			queueMicrotask(() => this.emit('frame', proto.HandshakeMessage.encode({ serverHello: {} }).finish()))
		}

		cb?.()
		return true
	}
}
const pairDevice: BinaryNode = {
	tag: 'iq',
	attrs: { type: 'set', id: 'pair', from: 's.whatsapp.net' },
	content: [{ tag: 'pair-device', attrs: {}, content: [{ tag: 'ref', attrs: {}, content: Buffer.from('ref') }] }]
}
let drain: (() => void) | undefined
jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))
const actual = await import('../../Utils/noise-handler')
jest.unstable_mockModule('../../Utils/noise-handler', () => ({
	...actual,
	makeNoiseHandler: () => {
		let isReady = false
		return {
			get isReady() {
				return isReady
			},
			encodeFrame: (data: Uint8Array) => data,
			encrypt: (data: Uint8Array) => data,
			processHandshake: () => new Uint8Array(),
			// what came early is read here, as in the real one
			finishInit: async () => {
				isReady = true
				drain?.()
				await new Promise(resolve => setTimeout(resolve, 5))
			},
			decodeFrame: async () => {}
		}
	}
}))
const { default: makeWASocket } = await import('../../Socket')
const { makeSession } = await import('../TestUtils/session')

it('answers what the server sent before the login was reported as written', async () => {
	const { state, clear } = await makeSession()
	const sock = makeWASocket({ auth: state, logger: P({ level: 'silent' }) })
	const ws = sock.ws as unknown as FakeSocketClient
	drain = () => ws.emit('CB:iq,type:set,pair-device', pairDevice)
	const qr = new Promise(resolve => sock.ev.on('connection.update', u => u.qr && resolve(true)))
	try {
		await expect(Promise.race([qr, new Promise(resolve => setTimeout(() => resolve(false), 500))])).resolves.toBe(true)
	} finally {
		await sock.end(undefined)
		await clear()
	}
})
