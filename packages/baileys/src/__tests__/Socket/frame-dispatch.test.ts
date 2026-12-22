import { jest } from '@jest/globals'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { BinaryNode } from '../../WABinary'

/** In-memory socket client: never connects */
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
	send(_data: Uint8Array | string, cb?: (err?: Error) => void) {
		cb?.()
		return true
	}
}

/** frames the fake noise handler hands to the socket on the next 'message' event */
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
const { makeSocket } = await import('../../Socket/socket')
const { makeSession } = await import('../TestUtils/session')

const settle = (ms = 50) => new Promise(resolve => setTimeout(resolve, ms))

const setup = async () => {
	const { state, clear } = await makeSession()
	const sock = makeSocket({ ...DEFAULT_CONNECTION_CONFIG, auth: state })
	const ws = sock.ws as unknown as FakeSocketClient
	const receive = async (...frames: BinaryNode[]) => {
		nextFrames = frames
		ws.emit('message', Buffer.alloc(0))
		await settle()
	}

	return {
		ws,
		receive,
		teardown: async () => {
			await sock.end(undefined)
			await clear()
		}
	}
}

const node: BinaryNode = { tag: 'ib', attrs: { from: 's.whatsapp.net' }, content: [{ tag: 'dirty', attrs: {} }] }

describe('received frame dispatch', () => {
	it('still reaches the other listeners when one listener throws', async () => {
		const { ws, receive, teardown } = await setup()
		try {
			const reached: string[] = []
			ws.on('frame', () => {
				throw new Error('frame listener failed')
			})
			ws.on('CB:ib,from:s.whatsapp.net', () => {
				throw new Error('specific listener failed')
			})
			ws.on('CB:ib,,dirty', () => reached.push('CB:ib,,dirty'))
			ws.on('CB:ib', () => reached.push('CB:ib'))

			await receive(node, node)
			expect(reached).toEqual(['CB:ib,,dirty', 'CB:ib', 'CB:ib,,dirty', 'CB:ib'])
		} finally {
			await teardown()
		}
	})

	it('logs a rejected async listener instead of leaving it unhandled', async () => {
		const { ws, receive, teardown } = await setup()
		const unhandled = jest.fn()
		const closed = jest.fn()
		process.on('unhandledRejection', unhandled)
		ws.on('close', closed)
		const listenerError = jest.spyOn(ws, 'onListenerError')
		try {
			const reached: string[] = []
			const failure = new Error('async listener failed')
			ws.on('CB:ib', async () => {
				throw failure
			})
			ws.on('CB:ib', () => reached.push('second'))

			await receive(node)
			expect(reached).toEqual(['second'])
			expect(listenerError).toHaveBeenCalledWith(failure, 'CB:ib')
			expect(unhandled).not.toHaveBeenCalled()
			expect(closed).not.toHaveBeenCalled()
		} finally {
			process.off('unhandledRejection', unhandled)
			await teardown()
		}
	})
})
