import { jest } from '@jest/globals'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { BinaryNode } from '../../WABinary'
import { decodeBinaryNode } from '../../WABinary'

/** every node the socket sent, decoded */
const sent: BinaryNode[] = []

class FakeSocketClient extends AbstractSocketClient {
	get isOpen() {
		return true
	}
	get isClosed() {
		return false
	}
	get isClosing() {
		return false
	}
	get isConnecting() {
		return false
	}
	connect() {}
	close() {}
	send(data: Uint8Array | string, cb?: (err?: Error) => void) {
		cb?.()
		if (typeof data !== 'string') {
			void decodeBinaryNode(Buffer.from(data))
				.then(node => {
					sent.push(node)
				})
				.catch(() => {})
		}

		return true
	}
}

let nextFrames: BinaryNode[] = []

jest.unstable_mockModule('../../Utils/noise-handler', () => ({
	verifyNoiseCertificateChain: () => {},
	makeNoiseHandler: () => ({
		encodeFrame: (data: Uint8Array) => data,
		encrypt: (data: Uint8Array) => data,
		processHandshake: async () => new Uint8Array(),
		finishInit: async () => {},
		decodeFrame: async (_data: Uint8Array, onFrame: (frame: BinaryNode) => void) => {
			const frames = nextFrames
			nextFrames = []
			for (const frame of frames) {
				onFrame(frame)
			}
		}
	})
}))

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { makeSession } = await import('../TestUtils/session')

const settle = (ms = 100) => new Promise(resolve => setTimeout(resolve, ms))

const setup = async () => {
	const { state, clear } = await makeSession()
	const sock = makeWASocket({ ...DEFAULT_CONNECTION_CONFIG, auth: state, markOnlineOnConnect: false })
	const qrs: string[] = []
	sock.ev.on('connection.update', ({ qr }) => {
		if (qr) qrs.push(qr)
	})
	const advSecretUpdates: string[] = []
	sock.ev.on('creds.update', ({ advSecretKey }) => {
		if (advSecretKey) advSecretUpdates.push(advSecretKey)
	})
	const deliver = (node: BinaryNode) => {
		nextFrames = [node]
		sock.ws.emit('message', Buffer.alloc(0))
	}

	return {
		sock,
		creds: state.creds,
		qrs,
		advSecretUpdates,
		receive: async (node: BinaryNode) => {
			deliver(node)
			await settle()
		},
		teardown: async () => {
			sent.length = 0
			await sock.end(undefined)
			await clear()
		}
	}
}

const pairDevice = (): BinaryNode => ({
	tag: 'iq',
	attrs: { id: 'pair-1', from: 's.whatsapp.net', type: 'set' },
	content: [
		{
			tag: 'pair-device',
			attrs: {},
			content: ['ref-1', 'ref-2', 'ref-3'].map(ref => ({ tag: 'ref', attrs: {}, content: Buffer.from(ref) }))
		}
	]
})

const regRefresh = (child: string): BinaryNode => ({
	tag: 'notification',
	attrs: { id: 'refresh-1', from: 's.whatsapp.net', type: 'companion_reg_refresh', t: '1700000000' },
	content: [{ tag: child, attrs: {} }]
})

/** ref and adv secret advertised by a pairing QR */
const parseQR = (qr: string) => {
	const [ref, , , adv] = qr.split('#')[1]!.split(',')
	return { ref, adv }
}

describe('companion_reg_refresh before pairing', () => {
	it.each(['companion_reg_refresh', 'pair-device-rotate-qr'])(
		'rotates the adv secret and re-renders the QR on screen (%s)',
		async child => {
			const { creds, qrs, advSecretUpdates, receive, teardown } = await setup()
			try {
				await receive(pairDevice())
				expect(qrs).toHaveLength(1)
				const before = parseQR(qrs[0]!)
				expect(before).toEqual({ ref: 'ref-1', adv: creds.advSecretKey })
				const oldSecret = creds.advSecretKey

				await receive(regRefresh(child))

				expect(creds.advSecretKey).not.toBe(oldSecret)
				expect(Buffer.from(creds.advSecretKey, 'base64')).toHaveLength(32)
				expect(qrs).toHaveLength(2)
				// same ref (the refresh does not spend one), new secret
				expect(parseQR(qrs[1]!)).toEqual({ ref: 'ref-1', adv: creds.advSecretKey })
				// apps persist creds from creds.update, so the new secret must reach it
				expect(advSecretUpdates).toEqual([parseQR(qrs[1]!).adv])
				expect(sent).toContainEqual(
					expect.objectContaining({
						tag: 'ack',
						attrs: expect.objectContaining({ id: 'refresh-1', class: 'notification', type: 'companion_reg_refresh' })
					})
				)
			} finally {
				await teardown()
			}
		}
	)

	it('ignores a refresh without an expected child', async () => {
		const { creds, qrs, receive, teardown } = await setup()
		try {
			await receive(pairDevice())
			const oldSecret = creds.advSecretKey
			await receive(regRefresh('something-else'))
			expect(creds.advSecretKey).toBe(oldSecret)
			expect(qrs).toHaveLength(1)
		} finally {
			await teardown()
		}
	})
})

describe('closing the socket when the QR arrives', () => {
	it('leaves no timer for the next QR behind', async () => {
		const { sock, receive, teardown } = await setup()
		const timers = jest.spyOn(globalThis, 'setTimeout')
		const cleared = jest.spyOn(globalThis, 'clearTimeout')
		try {
			sock.ev.on('connection.update', ({ qr }) => {
				if (qr) void sock.end(undefined)
			})
			await receive(pairDevice())

			const qrTimers = timers.mock.calls.flatMap(([, ms], i) => (ms === 60_000 ? [timers.mock.results[i]!.value] : []))
			expect(qrTimers).toHaveLength(1)
			expect(cleared.mock.calls.map(([timer]) => timer)).toContain(qrTimers[0])
		} finally {
			timers.mockRestore()
			cleared.mockRestore()
			await teardown()
		}
	})
})
