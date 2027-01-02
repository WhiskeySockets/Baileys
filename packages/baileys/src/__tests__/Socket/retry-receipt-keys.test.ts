import { jest } from '@jest/globals'
import P from 'pino'
import { proto } from '../../../WAProto/index.js'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { CacheStore, KeyPair, SignalDataSet, SignalKeyStore, UserFacingSocketConfig } from '../../Types'
import { type BinaryNode, decodeBinaryNode, getBinaryNodeChild } from '../../WABinary'

/** In-memory socket client that records every frame the socket sends */
class FakeSocketClient extends AbstractSocketClient {
	open = true
	onSend: ((frame: Buffer) => void) | undefined
	onConnect: (() => void) | undefined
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
		queueMicrotask(() => {
			this.emit('open')
			this.emit('frame', proto.HandshakeMessage.encode({ serverHello: {} }).finish())
			// the handshake is over by then
			setImmediate(() => this.onConnect?.())
		})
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
jest.unstable_mockModule('../../Utils/noise-handler', () => ({
	verifyNoiseCertificateChain: () => {},
	makeNoiseHandler: () => ({
		encodeFrame: (data: Uint8Array) => data,
		encrypt: (data: Uint8Array) => data,
		processHandshake: () => new Uint8Array(),
		finishInit: async () => {},
		decodeFrame: async () => {}
	})
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { initAuthCreds } = await import('../../Utils/auth-utils')

/** a promise with its resolver, to wait for a step or to hold one back */
const signal = () => {
	let resolve!: () => void
	const done = new Promise<void>(res => (resolve = res))
	return { done, resolve }
}

/** what `send` gets for a retry receipt; the ID is part of the frame as text */
const ID = 'RETRY-RECEIPT-ID'
/** a message that is delivered last, to know when the ones before it are done */
const LAST_ID = 'LAST-MESSAGE-ID'
const undecryptable: BinaryNode = {
	tag: 'message',
	attrs: { from: '222222222222222:3@lid', id: ID, type: 'text', t: '1700000000' },
	content: [{ tag: 'enc', attrs: { type: 'msg', v: '2' }, content: new Uint8Array([1]) }]
}

/** the message when its sender has sent it again `count` times */
const resent = (count: number): BinaryNode => ({
	...undecryptable,
	content: [{ tag: 'enc', attrs: { type: 'msg', v: '2', count: `${count}` }, content: new Uint8Array([1]) }]
})

/** ends the connection and waits until the socket is connected again */
const reconnect = async (ws: FakeSocketClient) => {
	const connected = signal()
	ws.onConnect = connected.resolve
	ws.open = false
	ws.emit('close')
	await connected.done
}

const once = <T extends unknown[]>(run: (...args: T) => Promise<void>) => {
	let ran = false
	return async (...args: T) => {
		if (ran) return
		ran = true
		await run(...args)
	}
}

const NOT_CONNECTED = { message: 'Connection Closed', output: { statusCode: 428 } }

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
	const ws = sock.ws as unknown as FakeSocketClient
	const connected = signal()
	ws.onConnect = connected.resolve
	sock.connect().catch(() => {})
	const frames: Buffer[] = []
	const lastAnswered = signal()
	ws.onSend = frame => {
		if (frame.includes(LAST_ID)) lastAnswered.resolve()
		if (!frame.includes(ID)) return
		frames.push(frame)
		steps.push('sent')
	}

	await connected.done
	return {
		sock,
		ws,
		steps,
		/** resolves when the message with `LAST_ID` is answered */
		lastAnswered: lastAnswered.done,
		/** delivers the message, and resolves when the socket is done with it */
		deliver: async (node: BinaryNode, event = 'CB:message') => {
			const [handle] = ws.listeners(event)
			await handle!(node)
		},
		/** what was sent: `retry <count>` or `ack` */
		answers: () =>
			Promise.all(
				frames.map(async frame => {
					const node = await decodeBinaryNode(frame)
					const count = getBinaryNodeChild(node, 'retry')?.attrs.count
					return count ? `retry ${count}` : node.tag
				})
			),
		/** whether each receipt has a `keys` node */
		hasKeys: () => Promise.all(frames.map(async frame => !!getBinaryNodeChild(await decodeBinaryNode(frame), 'keys'))),
		hasKey: (key = publicKey) => frames.map(frame => !!key && frame.includes(Buffer.from(key))),
		teardown: () => sock.end(undefined)
	}
}

describe('the pre-key of a retry receipt', () => {
	it('does not retry a failed save after the receipt connection ends', async () => {
		let attempts = 0
		const { sock, steps, teardown } = await setup(async ws => {
			if (++attempts !== 1) return
			await reconnect(ws)
			throw new Error('store busy')
		})
		try {
			await expect(sock.sendRetryRequest(undecryptable, true)).rejects.toMatchObject(NOT_CONNECTED)
			expect(attempts).toBe(1)
			expect(steps).toEqual([])
		} finally {
			await teardown()
		}
	})

	it('is saved before the receipt is sent', async () => {
		const saving = signal()
		const save = signal()
		const { sock, steps, hasKey, teardown } = await setup(() => {
			saving.resolve()
			return save.done
		})
		try {
			const request = sock.sendRetryRequest(undecryptable, true)
			await saving.done
			expect(steps).toEqual([])
			save.resolve()
			await request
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

	it('makes the request fail when the connection ends while it is saved', async () => {
		const { sock, ws, steps, teardown } = await setup(client => {
			client.open = false
		})
		try {
			expect(await sock.sendRetryRequest(undecryptable, true).catch(error => error)).toMatchObject(NOT_CONNECTED)
			expect(steps).toEqual(['saved'])
			// the same as without a connection to begin with
			expect(await sock.sendRetryRequest(undecryptable, true).catch(error => error)).toMatchObject(NOT_CONNECTED)
			expect(steps).toEqual(['saved'])
		} finally {
			ws.open = true
			await teardown()
		}
	})

	it('is not sent on the next connection when the socket reconnects while it is saved', async () => {
		const { sock, ws, steps, teardown } = await setup(reconnect)
		try {
			expect(await sock.sendRetryRequest(undecryptable, true).catch(error => error)).toMatchObject(NOT_CONNECTED)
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

	it.each([
		[
			'is left out',
			'its ID cannot be read from the store',
			() => Promise.reject(new Error('disk failure')),
			['retry 1']
		],
		['is not used up', 'the connection ends while it is prepared', reconnect, []]
	])('%s when %s', async (_, __, read, expected) => {
		const creds = initAuthCreds()
		creds.me = { id: '5511999999999:4@s.whatsapp.net', lid: '123456789012345:4@lid', name: 'Me' }
		const save = jest.fn(async () => {})
		const { sock, ws, answers, hasKeys, teardown } = await setup(() => {}, {
			auth: {
				creds,
				keys: {
					get: async type => {
						if (type === 'pre-key') await read(ws)
						return {}
					},
					set: save
				}
			}
		})
		const updates = jest.fn()
		sock.ev.on('creds.update', updates)
		save.mockClear()
		try {
			const request = sock.sendRetryRequest(undecryptable, true)
			if (expected.length) await request
			else await expect(request).rejects.toMatchObject(NOT_CONNECTED)
			expect(await answers()).toEqual(expected)
			expect(await hasKeys()).toEqual(expected.map(() => false))
			expect(save).not.toHaveBeenCalled()
			expect(updates).not.toHaveBeenCalled()
		} finally {
			await teardown()
		}
	})

	it.each([
		['sendRetryRequest', false],
		['a received message', true]
	])('is not replaced by a socket that has ended, with %s', async (_, isReceived) => {
		const message = resent(1)
		const fromAnotherChat = { ...message, attrs: { ...message.attrs, from: '333333333333333:3@lid', id: `${ID}-2` } }
		const request = ({ sock, deliver }: Awaited<ReturnType<typeof setup>>, node: BinaryNode) =>
			isReceived ? deliver(node) : sock.sendRetryRequest(node).catch(() => {})
		const saving = signal()
		const save = signal()
		const stored: { [id: string]: KeyPair } = {}
		const saves: string[] = []
		const storeOf = (socket: string): SignalKeyStore => ({
			get: async () => ({}),
			set: async data => {
				for (const [id, pair] of Object.entries(data['pre-key'] ?? {})) {
					if (socket === 'old' && id === '1') {
						saving.resolve()
						await save.done
					}

					saves.push(`${socket} ${id}`)
					stored[id] = pair!
				}
			}
		})
		const creds = initAuthCreds()
		creds.me = { id: '5511999999999:4@s.whatsapp.net', lid: '123456789012345:4@lid', name: 'Me' }
		const old = await setup(() => {}, { auth: { creds, keys: storeOf('old') } })
		const first = request(old, message)
		await saving.done
		// the second retry waits until the first one has saved its key
		const queued = signal()
		const { transaction } = old.sock.authState.keys
		old.sock.authState.keys.transaction = (work, key) => {
			const result = transaction(work, key)
			queued.resolve()
			return result
		}

		const second = request(old, fromAnotherChat)
		await queued.done
		await old.teardown()

		const replacement = await setup(() => {}, { auth: { creds: { ...creds }, keys: storeOf('new') } })
		try {
			await request(replacement, fromAnotherChat)
			expect(replacement.hasKey(stored[2]!.public)).toEqual([true])
			save.resolve()
			await Promise.all([first, second])
			expect(replacement.hasKey(stored[2]!.public)).toEqual([true])
			expect(saves).toEqual(['new 2', 'old 1'])
			// the ID of a key that was not saved stays free
			expect(creds.nextPreKeyId).toBe(2)
			expect(await old.answers()).toEqual([])
		} finally {
			save.resolve()
			await replacement.teardown()
		}
	})
})

describe.each([
	['with', true],
	['without', false]
])('a retry receipt whose connection ended, %s the retry manager', (_, enableRecentMessageCache) => {
	/** a cache with the retry counts; the first read runs `beforeGet` */
	const countCache = (beforeGet: () => Promise<void>): CacheStore => {
		const counts = new Map<string, unknown>()
		const before = once(beforeGet)
		return {
			get: async <T>(key: string) => {
				await before()
				return counts.get(key) as T
			},
			set: (key, value) => void counts.set(key, value),
			del: key => void counts.delete(key),
			flushAll: () => counts.clear()
		}
	}

	it('leaves the message unacked, so that the next delivery gets the next retry', async () => {
		const { ws, steps, deliver, answers, teardown } = await setup(once(reconnect), { enableRecentMessageCache })
		try {
			await deliver(resent(3))
			expect(ws.open).toBe(true)
			expect(steps).toEqual(['saved'])
			await deliver(resent(3))
			expect(await answers()).toEqual(['retry 5'])
			await deliver(resent(3))
			expect(await answers()).toEqual(['retry 5', 'ack'])
		} finally {
			await teardown()
		}
	})

	it('counts, so that the message is acked at last when every connection ends', async () => {
		const { deliver, answers, teardown } = await setup(reconnect, { enableRecentMessageCache })
		try {
			for (let retry = 3; retry <= 5; retry++) {
				await deliver(resent(2))
				expect(await answers()).toEqual([])
			}

			await deliver(resent(2))
			expect(await answers()).toEqual(['ack'])
		} finally {
			await teardown()
		}
	})

	it.each([
		['is not sent on the next connection when it has no keys', undecryptable, 'retry 2'],
		['is not replaced by an ack on the next connection when no retry is left', resent(5), 'ack']
	])('%s', async (_, message, nextAnswer) => {
		const { ws, deliver, answers, teardown } = await setup(() => {}, {
			enableRecentMessageCache,
			msgRetryCounterCache: countCache(() => reconnect(ws))
		})
		try {
			await deliver(message)
			expect(await answers()).toEqual([])
			await deliver(message)
			expect(await answers()).toEqual([nextAnswer])
		} finally {
			await teardown()
		}
	})

	it('is not sent on the next connection for a message that waited in the offline queue', async () => {
		const reconnected = signal()
		const { ws, deliver, answers, lastAnswered, teardown } = await setup(() => {}, {
			enableRecentMessageCache,
			msgRetryCounterCache: countCache(async () => {
				await reconnect(ws)
				reconnected.resolve()
			})
		})
		const offline = (id: string) => ({ ...undecryptable, attrs: { ...undecryptable.attrs, id, offline: '1' } })
		try {
			// the connection ends during the first message, while the second one waits
			await deliver(offline('ANOTHER-ID'))
			await deliver(offline(ID))
			await reconnected.done
			// the server sends it again
			await deliver(offline(ID))
			await deliver(offline(LAST_ID))
			await lastAnswered
			expect(await answers()).toEqual(['retry 1'])
		} finally {
			await teardown()
		}
	})
})

it('a retry receipt whose connection ended does not delete the session', async () => {
	const { sock, ws, deliver, answers, teardown } = await setup(() => {}, {
		enableRecentMessageCache: true,
		enableAutoSessionRecreation: true
	})
	const deleteSession = jest.fn(async () => {})
	sock.signalRepository.deleteSession = deleteSession
	const endConnection = once(() => reconnect(ws))
	sock.signalRepository.validateSession = async () => {
		await endConnection()
		return { exists: true }
	}

	try {
		await deliver(resent(1))
		expect(deleteSession).not.toHaveBeenCalled()
		await deliver(resent(1))
		expect(deleteSession).toHaveBeenCalledTimes(1)
		expect(await answers()).toEqual(['retry 3'])
	} finally {
		await teardown()
	}
})

describe.each([
	['with', true],
	['without', false]
])('a message that could not be read, %s the retry manager', (_, enableRecentMessageCache) => {
	const failing = (method: 'get' | 'set'): CacheStore => {
		const fail = async () => {
			throw new Error('cache outage')
		}

		return {
			get: method === 'get' ? fail : () => undefined,
			set: method === 'set' ? fail : () => {},
			del: () => {},
			flushAll: () => {}
		}
	}

	const recent = (node: BinaryNode): BinaryNode => ({
		...node,
		attrs: { ...node.attrs, t: `${Math.floor(Date.now() / 1000)}` }
	})

	it.each(['get', 'set'] as const)('is requested again when %s() of the retry cache fails', async method => {
		const { deliver, answers, teardown } = await setup(() => {}, {
			enableRecentMessageCache,
			msgRetryCounterCache: failing(method)
		})
		try {
			await deliver(undecryptable)
			expect(await answers()).toEqual(['retry 1'])
			await deliver(resent(3))
			// the message says how often it was sent again, so the limit still applies
			expect(await answers()).toEqual(['retry 1', 'retry 4'])
			await deliver(resent(5))
			expect(await answers()).toEqual(['retry 1', 'retry 4', 'ack'])
		} finally {
			await teardown()
		}
	})

	it('is requested again when a <status> arrives while the retry cache fails', async () => {
		const { ws, deliver, answers, teardown } = await setup(() => {}, {
			enableRecentMessageCache,
			enableAutoPlaceholderResend: false,
			msgRetryCounterCache: failing('get')
		})
		const { from: participant, ...attrs } = recent(undecryptable).attrs
		const status = { ...undecryptable, tag: 'status', attrs: { ...attrs, from: 'status@broadcast', participant } }
		try {
			await deliver(status as BinaryNode, 'CB:status')
			expect(await answers()).toEqual(['retry 1'])
			expect(ws.open).toBe(true)
		} finally {
			await teardown()
		}
	})

	it.each([
		['is requested again', undecryptable, 'retry 1'],
		['is still acked at the limit', resent(5), 'ack']
	])('%s when the phone cannot be asked for it', async (_, message, answer) => {
		const { deliver, answers, teardown } = await setup(() => {}, {
			enableRecentMessageCache,
			placeholderResendCache: failing('get')
		})
		try {
			await deliver(recent(message))
			expect(await answers()).toEqual([answer])
		} finally {
			await teardown()
		}
	})
})
