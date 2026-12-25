import { jest } from '@jest/globals'
import P from 'pino'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { CacheStore, SignalDataSet, SignalKeyStore, UserFacingSocketConfig } from '../../Types'
import { type BinaryNode, decodeBinaryNode, getBinaryNodeChild } from '../../WABinary'

/** In-memory socket client that records every frame the socket sends */
class FakeSocketClient extends AbstractSocketClient {
	open = true
	onSend: ((frame: Buffer) => void) | undefined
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
	}
	close() {}
	send(data: Uint8Array | string, cb?: (err?: Error) => void) {
		this.onSend?.(Buffer.from(data as Uint8Array))
		cb?.()
		return true
	}
}

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { initAuthCreds } = await import('../../Utils/auth-utils')

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/** what `send` gets for a retry receipt; the ID is part of the frame as text */
const ID = 'RETRY-RECEIPT-ID'
const undecryptable: BinaryNode = {
	tag: 'message',
	attrs: { from: '222222222222222:3@lid', id: ID, type: 'text', t: '1700000000' },
	content: [{ tag: 'enc', attrs: { type: 'msg', v: '2' }, content: new Uint8Array([1]) }]
}

/** what `send` gets for the message when its sender has sent it again `count` times */
const resent = (count: number): BinaryNode => ({
	...undecryptable,
	content: [{ tag: 'enc', attrs: { type: 'msg', v: '2', count: `${count}` }, content: new Uint8Array([1]) }]
})

/** ends the connection and waits until the socket is connected again */
const reconnect = async (ws: FakeSocketClient) => {
	ws.open = false
	ws.emit('close')
	while (!ws.open) await sleep(1)
}

const once = <T extends unknown[]>(run: (...args: T) => Promise<void>) => {
	let ran = false
	return async (...args: T) => {
		if (ran) return
		ran = true
		await run(...args)
	}
}

/** `save` runs whenever the store is asked to save a pre-key */
const setup = async (
	save: (ws: FakeSocketClient) => Promise<void> | void,
	config: Partial<UserFacingSocketConfig> = {}
) => {
	const creds = initAuthCreds()
	creds.me = { id: '5511999999999:4@s.whatsapp.net', lid: '123456789012345:4@lid', name: 'Me' }
	const steps: string[] = []
	let publicKey: Uint8Array | undefined
	const keys: SignalKeyStore = {
		get: async () => ({}),
		set: async (data: SignalDataSet) => {
			const [pair] = Object.values(data['pre-key'] ?? {})
			if (!pair) return
			publicKey = pair.public
			await save(ws)
			steps.push('saved')
		}
	}
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		logger: P({ level: 'silent' }),
		markOnlineOnConnect: false,
		fireInitQueries: false,
		transactionOpts: { maxCommitRetries: 2, delayBetweenTriesMs: 5 },
		auth: { creds, keys },
		autoConnect: false,
		reconnect: () => 0,
		retryRequestDelayMs: 0,
		...config
	})
	sock.connect().catch(() => {})
	const ws = sock.ws as unknown as FakeSocketClient
	const frames: Buffer[] = []
	ws.onSend = frame => {
		if (!frame.includes(ID)) return
		frames.push(frame)
		steps.push('sent')
	}

	await sleep(20)
	return {
		sock,
		ws,
		steps,
		/** delivers the message, and resolves when the socket is done with it */
		deliver: async (node: BinaryNode) => {
			const [handle] = ws.listeners('CB:message')
			await handle!(node)
		},
		/** what was sent: `retry <count>` or `ack` */
		answers: () =>
			Promise.all(
				frames.map(async frame => {
					// 3 bytes of length, after the header of the first frame
					const node = await decodeBinaryNode(frame.subarray(frame.subarray(0, 2).toString() === 'WA' ? 7 : 3))
					const count = getBinaryNodeChild(node, 'retry')?.attrs.count
					return count ? `retry ${count}` : node.tag
				})
			),
		hasKey: () => frames.map(frame => !!publicKey && frame.includes(Buffer.from(publicKey))),
		teardown: () => sock.end(undefined)
	}
}

describe('the pre-key of a retry receipt', () => {
	it('is saved before the receipt is sent', async () => {
		const { sock, steps, hasKey, teardown } = await setup(async () => void (await sleep(30)))
		try {
			await sock.sendRetryRequest(undecryptable, true)
			expect(steps).toEqual(['saved', 'sent'])
			expect(hasKey()).toEqual([true])
		} finally {
			await teardown()
		}
	})

	it('is left out when it could not be saved', async () => {
		const { sock, steps, hasKey, teardown } = await setup(() => Promise.reject(new Error('disk full')))
		try {
			await sock.sendRetryRequest(undecryptable, true)
			expect(steps).toEqual(['sent'])
			expect(hasKey()).toEqual([false])
		} finally {
			await teardown()
		}
	})

	it('does not make the request fail when the connection ends while it is saved', async () => {
		const { sock, ws, steps, teardown } = await setup(client => {
			client.open = false
		})
		try {
			await expect(sock.sendRetryRequest(undecryptable, true)).resolves.toBeUndefined()
			expect(steps).toEqual(['saved'])
			// without a connection to begin with, it fails as before
			await expect(sock.sendRetryRequest(undecryptable, true)).rejects.toThrow('Connection Closed')
		} finally {
			ws.open = true
			await teardown()
		}
	})

	it('is not sent on the next connection when the socket reconnects while it is saved', async () => {
		const { sock, ws, steps, teardown } = await setup(async client => {
			client.open = false
			client.emit('close')
			await sleep(30)
		})
		try {
			await expect(sock.sendRetryRequest(undecryptable, true)).resolves.toBeUndefined()
			expect(ws.open).toBe(true)
			expect(steps).toEqual(['saved'])
		} finally {
			await teardown()
		}
	})

	it('does not hide that the receipt could not be written', async () => {
		const { sock, ws, steps, teardown } = await setup(() => {})
		try {
			ws.onSend = () => {
				ws.open = false
				throw new Error('write failed')
			}

			await expect(sock.sendRetryRequest(undecryptable, true)).rejects.toThrow('write failed')
			expect(steps).toEqual(['saved'])
		} finally {
			ws.onSend = undefined
			await teardown()
		}
	})

	it('makes the request fail when an allocated key is missing', async () => {
		const { sock, steps, teardown } = await setup(() => {})
		try {
			// one key is allocated but not uploaded, and the store doesn't have it
			sock.authState.creds.nextPreKeyId = sock.authState.creds.firstUnuploadedPreKeyId + 1
			await expect(sock.sendRetryRequest(undecryptable, true)).rejects.toThrow()
			expect(steps).toEqual([])
		} finally {
			await teardown()
		}
	})
})

describe.each([
	['with', true],
	['without', false]
])('a retry receipt whose connection ended, %s the retry manager', (_, enableRecentMessageCache) => {
	it('leaves the message unacked and does not use up its last retry', async () => {
		const { ws, steps, deliver, answers, teardown } = await setup(once(reconnect), { enableRecentMessageCache })
		try {
			await deliver(resent(4))
			expect(ws.open).toBe(true)
			expect(steps).toEqual(['saved'])

			// the server sends the message again, since it got no answer
			await deliver(resent(4))
			expect(await answers()).toEqual(['retry 5'])
			await deliver(resent(4))
			expect(await answers()).toEqual(['retry 5', 'ack'])
		} finally {
			await teardown()
		}
	})

	/** `slow` runs in the given method of the cache with the retry counts */
	const countCache = (method: 'get' | 'set', slow: () => Promise<void>): CacheStore => {
		const counts = new Map<string, unknown>()
		return {
			get: async <T>(key: string) => {
				if (method === 'get') await slow()
				return counts.get(key) as T
			},
			set: async (key, value) => {
				counts.set(key, value)
				if (method === 'set') await slow()
			},
			del: key => void counts.delete(key),
			flushAll: () => counts.clear()
		}
	}

	it('is not sent on the next connection when it has no keys', async () => {
		const { ws, deliver, answers, teardown } = await setup(() => {}, {
			enableRecentMessageCache,
			msgRetryCounterCache: countCache(
				'set',
				once(() => reconnect(ws))
			)
		})
		try {
			await deliver(undecryptable)
			expect(await answers()).toEqual([])
			await deliver(undecryptable)
			expect(await answers()).toEqual(['retry 1'])
		} finally {
			await teardown()
		}
	})

	it('is not replaced by an ack on the next connection when no retry is left', async () => {
		const { ws, deliver, answers, teardown } = await setup(() => {}, {
			enableRecentMessageCache,
			msgRetryCounterCache: countCache(
				'get',
				once(() => reconnect(ws))
			)
		})
		try {
			await deliver(resent(5))
			expect(await answers()).toEqual([])
			await deliver(resent(5))
			expect(await answers()).toEqual(['ack'])
		} finally {
			await teardown()
		}
	})

	it('keeps the count of a retry that was sent in the meantime', async () => {
		let another: Promise<void> | undefined
		const { sock, answers, teardown } = await setup(
			once(async ws => {
				await reconnect(ws)
				// it counts now, and saves its key after this one
				another = sock.sendRetryRequest(undecryptable)
				await sleep(10)
			}),
			{ enableRecentMessageCache }
		)
		try {
			await sock.sendRetryRequest(undecryptable, true)
			await another
			await sock.sendRetryRequest(undecryptable)
			expect(await answers()).toEqual(['retry 2', 'retry 3'])
		} finally {
			await teardown()
		}
	})
})
