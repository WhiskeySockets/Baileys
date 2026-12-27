import { jest } from '@jest/globals'
import P from 'pino'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { BinaryNode } from '../../WABinary'
import { decodeBinaryNode, encodeBinaryNode } from '../../WABinary'

/** In-memory socket client: never connects, records what the socket sends */
class FakeSocketClient extends AbstractSocketClient {
	sent: Uint8Array[] = []
	/** fail the next send whose bytes this returns true for */
	failNext?: (data: Uint8Array) => boolean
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
		if (typeof data !== 'string') {
			if (this.failNext?.(data)) {
				this.failNext = undefined
				cb?.(new Error('write failed'))
				return false
			}

			this.sent.push(data)
		}

		cb?.()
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
const { makeSocket } = await import('../../Socket/socket')
const { makeSession } = await import('../TestUtils/session')

/** What WhatsApp Web asks for at a time */
const BATCH_SIZE = 200

const settle = (ms = 300) => new Promise(resolve => setTimeout(resolve, ms))

const isBatchRequest = async (data: Uint8Array) => {
	try {
		const node = await decodeBinaryNode(Buffer.from(data))
		return node.tag === 'ib' && Array.isArray(node.content) && node.content[0]?.tag === 'offline_batch'
	} catch {
		// not a binary node (handshake bytes)
		return false
	}
}

/** decodeBinaryNode is async, so the fake client compares against the encoded request instead */
const encodedBatchRequest = Buffer.from(
	encodeBinaryNode({
		tag: 'ib',
		attrs: {},
		content: [{ tag: 'offline_batch', attrs: { count: BATCH_SIZE.toString() } }]
	})
)
const looksLikeBatchRequest = (data: Uint8Array) => encodedBatchRequest.equals(Buffer.from(data))

const setup = async (
	logger = DEFAULT_CONNECTION_CONFIG.logger,
	{ accountSyncCounter = 0, autoConnect = true } = {}
) => {
	const { state, clear } = await makeSession()
	state.creds.accountSyncCounter = accountSyncCounter
	if (!autoConnect) state.creds.me = { id: '15550000001:1@s.whatsapp.net' }
	const sock = makeSocket({ ...DEFAULT_CONNECTION_CONFIG, auth: state, logger, autoConnect })
	const ws = sock.ws as unknown as FakeSocketClient
	const receive = async (frames: BinaryNode[], wait?: number) => {
		nextFrames = frames
		ws.emit('message', Buffer.alloc(0))
		await settle(wait)
	}

	/** number of <ib><offline_batch/></ib> requests the socket has sent */
	const batchRequests = async () => {
		let count = 0
		for (const data of ws.sent) {
			if (await isBatchRequest(data)) {
				count += 1
			}
		}

		return count
	}

	return {
		sock,
		ws,
		receive,
		batchRequests,
		teardown: async () => {
			await sock.end(undefined)
			await clear()
		}
	}
}

const offlinePreview: BinaryNode = {
	tag: 'ib',
	attrs: { from: 's.whatsapp.net' },
	content: [{ tag: 'offline_preview', attrs: { count: '250', message: '200', receipt: '50' } }]
}

const offlineEnd: BinaryNode = {
	tag: 'ib',
	attrs: { from: 's.whatsapp.net' },
	content: [{ tag: 'offline', attrs: { count: '250' } }]
}

/** stanzas the server delivers as part of the offline catch-up carry the 'offline' attribute */
const offlineBatch = (size: number, start = 0): BinaryNode[] =>
	Array.from({ length: size }, (_, i) => ({
		tag: 'notification',
		attrs: { id: `n-${start + i}`, from: 's.whatsapp.net', type: 'unknown-test', offline: '0' }
	}))

describe('offline catch-up batches', () => {
	it('requests the first batch on offline_preview', async () => {
		const { receive, batchRequests, teardown } = await setup()
		try {
			await receive([offlinePreview])
			expect(await batchRequests()).toBe(1)
		} finally {
			await teardown()
		}
	})

	it('logs the offline_preview counts', async () => {
		const lines: string[] = []
		const logger = P({ level: 'info' }, { write: (line: string) => lines.push(line) })
		const { receive, teardown } = await setup(logger)
		try {
			await receive([offlinePreview])
			const entry = lines
				.map(line => JSON.parse(line) as { msg?: string; attrs?: Record<string, string> })
				.find(({ msg }) => msg === 'offline preview received')
			expect(entry?.attrs).toEqual({ count: '250', message: '200', receipt: '50' })
		} finally {
			await teardown()
		}
	})

	it('requests the next batch once a batch has been delivered', async () => {
		const { receive, batchRequests, teardown } = await setup()
		try {
			await receive([offlinePreview])
			await receive(offlineBatch(BATCH_SIZE))
			expect(await batchRequests()).toBe(2)

			await receive(offlineBatch(BATCH_SIZE, BATCH_SIZE))
			expect(await batchRequests()).toBe(3)
		} finally {
			await teardown()
		}
	})

	it('waits until at most 200 stanzas are unhandled, or none was handled for ten seconds', async () => {
		const { ws, batchRequests, teardown } = await setup()
		const deliver = async (frames: BinaryNode[], backlog: number) => {
			nextFrames = frames
			ws.emit('message', Buffer.alloc(0))
			ws.emit('offline-backlog', backlog)
			await jest.advanceTimersByTimeAsync(150)
		}

		try {
			jest.useFakeTimers()
			await deliver([offlinePreview], 0)
			await deliver(offlineBatch(BATCH_SIZE), 200)
			expect(await batchRequests()).toBe(2)

			await deliver(offlineBatch(BATCH_SIZE, BATCH_SIZE), 390)
			expect(await batchRequests()).toBe(2)
			ws.emit('offline-backlog', 201)
			await jest.advanceTimersByTimeAsync(1_000)
			expect(await batchRequests()).toBe(2)
			ws.emit('offline-backlog', 200)
			await jest.advanceTimersByTimeAsync(0)
			expect(await batchRequests()).toBe(3)
			// asked for once, not again for every stanza that is handled
			for (let backlog = 199; backlog > 150; backlog--) ws.emit('offline-backlog', backlog)
			await jest.advanceTimersByTimeAsync(1_000)
			expect(await batchRequests()).toBe(3)

			// a slow handler puts the request off, one that never ends doesn't
			await deliver(offlineBatch(BATCH_SIZE, 2 * BATCH_SIZE), 350)
			await jest.advanceTimersByTimeAsync(9_000)
			ws.emit('offline-backlog', 349)
			await jest.advanceTimersByTimeAsync(9_900)
			expect(await batchRequests()).toBe(3)
			await jest.advanceTimersByTimeAsync(100)
			expect(await batchRequests()).toBe(4)
		} finally {
			jest.useRealTimers()
			await teardown()
		}
	})

	it('waits only once for a handler that never ends', async () => {
		const { ws, batchRequests, teardown } = await setup()
		const deliver = async (frames: BinaryNode[], backlog: number) => {
			nextFrames = frames
			ws.emit('message', Buffer.alloc(0))
			ws.emit('offline-backlog', backlog)
			await jest.advanceTimersByTimeAsync(150)
		}

		try {
			jest.useFakeTimers()
			await deliver([offlinePreview], 0)
			await deliver(offlineBatch(BATCH_SIZE), 300)
			expect(await batchRequests()).toBe(1)
			await jest.advanceTimersByTimeAsync(10_000)
			expect(await batchRequests()).toBe(2)

			await deliver(offlineBatch(BATCH_SIZE, BATCH_SIZE), 500)
			await deliver(offlineBatch(BATCH_SIZE, 2 * BATCH_SIZE), 700)
			expect(await batchRequests()).toBe(4)

			// it goes on, so the limit counts again
			ws.emit('offline-backlog', 699)
			await deliver(offlineBatch(BATCH_SIZE, 3 * BATCH_SIZE), 899)
			expect(await batchRequests()).toBe(4)
		} finally {
			jest.useRealTimers()
			await teardown()
		}
	})

	it('does not ask after the end of the catch-up when the backlog gets smaller', async () => {
		const { ws, receive, batchRequests, teardown } = await setup()
		try {
			await receive([offlinePreview])
			ws.emit('offline-backlog', 300)
			await receive(offlineBatch(BATCH_SIZE))
			await receive([offlineEnd])
			ws.emit('offline-backlog', 10)
			await settle()
			expect(await batchRequests()).toBe(1)
		} finally {
			await teardown()
		}
	})

	it('asks again once something has arrived, but not within 100 ms of the last request', async () => {
		const { ws, batchRequests, teardown } = await setup()
		const deliver = async (frames: BinaryNode[]) => {
			nextFrames = frames
			ws.emit('message', Buffer.alloc(0))
			await jest.advanceTimersByTimeAsync(0)
		}

		try {
			jest.useFakeTimers()
			await deliver([offlinePreview])
			expect(await batchRequests()).toBe(1)

			// the server sent only a part: 100 ms after the request the next one goes out all the same
			await jest.advanceTimersByTimeAsync(40)
			await deliver(offlineBatch(10))
			await jest.advanceTimersByTimeAsync(30)
			// more stanzas do not put it off
			await deliver(offlineBatch(10, 10))
			await jest.advanceTimersByTimeAsync(29)
			expect(await batchRequests()).toBe(1)
			await jest.advanceTimersByTimeAsync(1)
			expect(await batchRequests()).toBe(2)

			// nothing has arrived since then, so nothing is asked for
			await jest.advanceTimersByTimeAsync(1000)
			expect(await batchRequests()).toBe(2)

			// the answer took longer than 100 ms: nothing to wait for
			await deliver(offlineBatch(1, 20))
			await jest.advanceTimersByTimeAsync(1)
			expect(await batchRequests()).toBe(3)
		} finally {
			jest.useRealTimers()
			await teardown()
		}
	})

	describe('the end of the catch-up', () => {
		const setupEnd = async (accountSyncCounter = 1) => {
			const { sock, ws, teardown } = await setup(undefined, { accountSyncCounter, autoConnect: false })
			const reports: boolean[] = []
			sock.ev.on('connection.update', ({ receivedPendingNotifications: isDone }) => {
				if (isDone !== undefined) reports.push(isDone)
			})
			const connect = async () => {
				sock.connect().catch(() => {})
				await settle(20)
			}

			await connect()
			const end = () => ws.emit('CB:ib,,offline', offlineEnd)
			return { sock, ws, reports, connect, end, teardown: () => (jest.useRealTimers(), teardown()) }
		}

		it.each([
			['when nothing waits', 0, 1],
			['during the first sync of a new login', 5, 0]
		])('is reported at once %s', async (_name, backlog, accountSyncCounter) => {
			const { ws, reports, end, teardown } = await setupEnd(accountSyncCounter)
			try {
				ws.emit('offline-backlog', backlog)
				end()
				expect(reports).toEqual([false, true])
			} finally {
				await teardown()
			}
		})

		it('is reported once per connection, after the stanzas that wait', async () => {
			const { sock, ws, reports, connect, end, teardown } = await setupEnd()
			try {
				ws.emit('offline-backlog', 2)
				end()
				ws.emit('offline-backlog', 1)
				expect(reports).toEqual([false])
				ws.emit('offline-backlog', 0)
				expect(reports).toEqual([false, true])
				end()
				ws.emit('offline-backlog', 1)
				ws.emit('offline-backlog', 0)
				expect(reports).toEqual([false, true])

				await sock.disconnect()
				await connect()
				end()
				expect(reports).toEqual([false, true, false, true])
			} finally {
				await teardown()
			}
		})

		it('waits ten seconds at most, also when some stanzas are handled meanwhile', async () => {
			const { ws, reports, end, teardown } = await setupEnd()
			try {
				jest.useFakeTimers()
				ws.emit('offline-backlog', 3)
				end()
				jest.advanceTimersByTime(9_000)
				ws.emit('offline-backlog', 2)
				jest.advanceTimersByTime(999)
				expect(reports).toEqual([false])
				jest.advanceTimersByTime(1)
				expect(reports).toEqual([false, true])
				ws.emit('offline-backlog', 0)
				expect(reports).toEqual([false, true])
			} finally {
				await teardown()
			}
		})

		it('is reported also when the server starts to send more meanwhile', async () => {
			const { ws, reports, end, teardown } = await setupEnd()
			try {
				ws.emit('offline-backlog', 1)
				end()
				ws.emit('CB:ib,,offline_preview', offlinePreview)
				expect(reports).toEqual([false])
				ws.emit('offline-backlog', 0)
				expect(reports).toEqual([false, true])
			} finally {
				await teardown()
			}
		})

		it('is not reported after the connection has ended', async () => {
			const { ws, reports, end, teardown } = await setupEnd()
			try {
				jest.useFakeTimers()
				ws.emit('offline-backlog', 3)
				end()
				ws.emit('close')
				ws.emit('offline-backlog', 0)
				jest.advanceTimersByTime(20_000)
				expect(reports).toEqual([false])
			} finally {
				await teardown()
			}
		})

		it('is reported also when a listener throws', async () => {
			const { sock, ws, reports, end, teardown } = await setupEnd()
			try {
				sock.ev.on('messages.upsert', () => {
					throw new Error('from the app')
				})
				sock.ev.emit('messages.upsert', { messages: [{ key: { id: 'A' } }], type: 'append' })
				ws.emit('offline-backlog', 1)
				end()
				ws.emit('offline-backlog', 0)
				expect(reports).toEqual([false, true])
			} finally {
				await teardown()
			}
		})
	})

	it('stops requesting batches when the catch-up ends', async () => {
		const { receive, batchRequests, teardown } = await setup()
		try {
			await receive([offlinePreview])
			await receive([...offlineBatch(50), offlineEnd])
			expect(await batchRequests()).toBe(1)

			// stanzas marked offline after the end do not restart the catch-up
			await receive(offlineBatch(10, 50))
			expect(await batchRequests()).toBe(1)
		} finally {
			await teardown()
		}
	})

	it('stops requesting batches when the connection closes', async () => {
		const { ws, receive, batchRequests, teardown } = await setup()
		try {
			// within the 100 ms, so the next request is still to come
			await receive([offlinePreview], 0)
			await receive(offlineBatch(10), 0)
			ws.emit('close')
			await settle()
			expect(await batchRequests()).toBe(1)
		} finally {
			await teardown()
		}
	})

	it('retries a batch request that failed to send', async () => {
		const { ws, receive, batchRequests, teardown } = await setup()
		try {
			await receive([offlinePreview])
			ws.failNext = looksLikeBatchRequest
			await receive(offlineBatch(BATCH_SIZE))
			expect(ws.failNext).toBeUndefined()
			expect(await batchRequests()).toBe(2)
		} finally {
			await teardown()
		}
	})

	it('does not request batches for live stanzas', async () => {
		const { receive, batchRequests, teardown } = await setup()
		try {
			await receive([{ tag: 'notification', attrs: { id: 'live', from: 's.whatsapp.net', type: 'unknown-test' } }])
			expect(await batchRequests()).toBe(0)
		} finally {
			await teardown()
		}
	})
})
