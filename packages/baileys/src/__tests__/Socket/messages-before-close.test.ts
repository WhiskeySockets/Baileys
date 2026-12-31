import { jest } from '@jest/globals'
import { readFileSync } from 'fs'
import { deflateSync } from 'node:zlib'
import P from 'pino'
import { proto } from '../../../WAProto/index.js'
import { AbstractSocketClient } from '../../Socket/Client/types'
import { DisconnectReason, type UserFacingSocketConfig } from '../../Types'
import { type BinaryNode, decodeBinaryNode } from '../../WABinary'

/** a server that accepts every connection and answers nothing after the handshake */
class FakeSocketClient extends AbstractSocketClient {
	open = false
	frames = 0
	sent: BinaryNode[] = []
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
		this.frames = 0
		queueMicrotask(() => this.emit('open'))
	}
	async close() {
		this.open = false
	}
	drop() {
		this.open = false
		this.emit('close')
	}
	send(data: Uint8Array | string, cb?: (err?: Error) => void) {
		cb?.()
		if (++this.frames === 1) {
			queueMicrotask(() => this.emit('frame', proto.HandshakeMessage.encode({ serverHello: {} }).finish()))
		} else if (this.frames > 2) {
			void decodeBinaryNode(Buffer.from(data as Uint8Array)).then(node => this.sent.push(node))
		}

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

const { default: makeWASocket } = await import('../../Socket')
const { BufferJSON, encodeWAMessage } = await import('../../Utils/generics')
const { makeSession } = await import('../TestUtils/session')

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const until = async (isDone: () => boolean) => {
	const giveUpAt = Date.now() + 4_000
	while (!isDone()) {
		if (Date.now() > giveUpAt) throw new Error('waited too long')
		await sleep(1)
	}
}

const textMessage = (id: string, attrs: Record<string, string> = {}): BinaryNode => ({
	tag: 'message',
	attrs: { id, from: '9990002@lid', type: 'text', t: '1700000000', ...attrs },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: Buffer.from(id) }]
})

const setup = async (config: Partial<UserFacingSocketConfig> = {}) => {
	const { state, clear } = await makeSession()
	state.creds.me = { id: '15550000001:1@s.whatsapp.net', lid: '9990001:1@lid', name: 'Test' }
	const storeCalls: string[] = []
	for (const name of ['get', 'set'] as const) {
		const call = state.keys[name] as (...args: unknown[]) => unknown
		state.keys[name] = ((...args: unknown[]) => {
			storeCalls.push(name)
			return call(...args)
		}) as never
	}

	const warnings: unknown[][] = []
	const logger = P({ level: 'silent' })
	logger.child = () => logger as never
	logger.warn = ((...args: unknown[]) => warnings.push(args)) as never
	const sock = makeWASocket({
		auth: state,
		logger,
		markOnlineOnConnect: false,
		fireInitQueries: false,
		retryRequestDelayMs: 0,
		...(config.autoConnect === false && { reconnect: false }),
		...config
	})
	const ws = sock.ws as unknown as FakeSocketClient
	const seen: string[] = []
	sock.ev.on('messages.upsert', ({ messages }) => seen.push(...messages.map(({ key }) => key.id!)))
	sock.ev.on('creds.update', ({ me }) => me && seen.push(`name ${me.name}`))
	sock.ev.on('connection.update', ({ connection }) => connection === 'close' && seen.push('close'))

	let finishDecryption!: () => void
	const saved = new Promise<void>(resolve => (finishDecryption = resolve))
	const decrypted: string[] = []
	sock.signalRepository.decryptMessage = async ({ ciphertext }) => {
		decrypted.push(Buffer.from(ciphertext).toString())
		await saved
		return encodeWAMessage({ conversation: 'secret text' }) as Uint8Array
	}

	if (config.autoConnect === false) sock.connect().catch(() => {})
	await until(() => ws.frames >= 2)
	await sleep(5)
	sock.ev.flush()
	return {
		sock,
		ws,
		seen,
		decrypted,
		storeCalls,
		warnings,
		finishDecryption,
		/** hands over a message and waits until its decryption runs */
		startMessage: async (node: BinaryNode) => {
			ws.emit(`CB:${node.tag}`, node)
			await until(() => decrypted.includes(node.attrs.id!))
		},
		answersTo: (id: string) => ws.sent.filter(({ attrs }) => attrs.id === id).map(({ tag }) => tag),
		closed: () => until(() => seen.includes('close')),
		teardown: async () => {
			finishDecryption()
			await sock.end(undefined)
			await clear()
		}
	}
}

type Setup = Awaited<ReturnType<typeof setup>>

describe('a message that is being processed when the connection ends', () => {
	it.each<[string, Partial<UserFacingSocketConfig>, (test: Setup) => unknown]>([
		['a stream error', {}, ({ ws }) => ws.emit('CB:stream:error', { tag: 'stream:error', attrs: { code: '515' } })],
		['a lost connection', {}, ({ ws }) => ws.drop()],
		['end()', {}, ({ sock }) => void sock.end(undefined)],
		['end() twice', {}, ({ sock }) => void Promise.all([sock.end(undefined), sock.end(undefined)])],
		['logout()', {}, ({ sock }) => void sock.logout()],
		['destroy()', { autoConnect: false }, ({ sock }) => void sock.destroy()],
		['disconnect()', { autoConnect: false }, ({ sock }) => void sock.disconnect()],
		[
			'disconnect() and end()',
			{ autoConnect: false },
			({ sock }) => void Promise.all([sock.disconnect(), sock.end(undefined)])
		]
	])('reaches the app before the close: %s', async (_, config, end) => {
		const test = await setup(config)
		const { seen, startMessage, finishDecryption, closed, warnings, teardown } = test
		try {
			await startMessage(textMessage('STARTED'))
			end(test)
			await sleep(20)
			expect(seen).toEqual([])

			finishDecryption()
			await closed()
			await sleep(20)
			expect(seen).toEqual(['STARTED', 'close'])
			expect(warnings).toEqual([])
		} finally {
			await teardown()
		}
	})

	it.each([true, false])(
		'delivers once before close while the receipt callback is pending (write succeeds: %s)',
		async succeeds => {
			const { sock, ws, seen, warnings, finishDecryption, startMessage, closed, teardown, answersTo } = await setup(
				succeeds ? {} : { autoConnect: false }
			)
			let complete: ((error?: Error) => void) | undefined
			const send = ws.send.bind(ws)
			ws.send = (data, callback) => {
				complete = callback
				return send(data)
			}

			try {
				await startMessage(textMessage('HELD'))
				finishDecryption()
				await until(() => ws.sent.some(({ tag, attrs }) => tag === 'receipt' && attrs.id === 'HELD'))
				ws.drop()
				await closed()
				expect(seen).toEqual(['HELD', 'close'])
				expect(warnings).toEqual([])
				if (!succeeds) {
					ws.send = send
					sock.connect().catch(() => {})
					await until(() => ws.frames >= 2)
				}

				complete?.(succeeds ? undefined : new Error('closed'))
				await sleep(10)
				expect(answersTo('HELD')).toEqual(['receipt'])
				expect(seen).toEqual(['HELD', 'close'])
			} finally {
				complete?.()
				await teardown()
			}
		}
	)

	it('reaches the app before the close during the offline sync, and so does changed login data', async () => {
		const { sock, seen, startMessage, finishDecryption, closed, teardown } = await setup()
		try {
			sock.ev.buffer()
			await startMessage(
				textMessage('OFFLINE', { from: '9990001@lid', recipient: '9990002@lid', notify: 'New name', offline: '0' })
			)
			void sock.end(undefined)
			await sleep(20)
			finishDecryption()
			await closed()
			expect(seen).toHaveLength(3)
			expect(seen).toEqual(expect.arrayContaining(['OFFLINE', 'name New name']))
			expect(seen[2]).toBe('close')
		} finally {
			await teardown()
		}
	})

	it('reaches the app before the close, and so does one of another chat that finishes later', async () => {
		const { sock, ws, seen, closed, teardown } = await setup()
		const finish = new Map<string, () => void>()
		sock.signalRepository.decryptMessage = async ({ ciphertext }) => {
			await new Promise<void>(resolve => finish.set(Buffer.from(ciphertext).toString(), resolve))
			return encodeWAMessage({ conversation: 'secret text' }) as Uint8Array
		}

		try {
			ws.emit('CB:message', textMessage('FIRST'))
			ws.emit('CB:message', textMessage('SECOND', { from: '9990003@lid' }))
			await until(() => finish.size === 2)
			void sock.end(undefined)
			await sleep(20)
			finish.get('FIRST')!()
			await sleep(50)
			expect(seen).not.toContain('close')
			finish.get('SECOND')!()
			await closed()
			expect(seen).toEqual(['FIRST', 'SECOND', 'close'])
		} finally {
			for (const release of finish.values()) release()
			await teardown()
		}
	})

	it('is not reported as too slow when it finished in time', async () => {
		const { sock, warnings, startMessage, finishDecryption, closed, teardown } = await setup()
		try {
			await startMessage(textMessage('IN-TIME'))
			void sock.end(undefined)
			await sleep(20)
			finishDecryption()
			await closed()
			await sleep(2_100)
			expect(warnings).toEqual([])
		} finally {
			await teardown()
		}
	})

	it('holds the close back for 2 seconds at most, and is reported once without its content', async () => {
		const { sock, seen, warnings, startMessage, teardown } = await setup()
		try {
			await startMessage(textMessage('HANGS'))
			const start = Date.now()
			await sock.end(undefined)
			expect(Date.now() - start).toBeGreaterThan(1_900)
			expect(Date.now() - start).toBeLessThan(4_000)
			expect(seen).toEqual(['close'])
			expect(warnings).toEqual([[{ messages: 1 }, expect.any(String)]])
		} finally {
			await teardown()
		}
	})

	it('that hangs holds back only the close of its own connection', async () => {
		const { sock, ws, seen, warnings, startMessage, finishDecryption, teardown } = await setup({ autoConnect: false })
		try {
			await startMessage(textMessage('HANGS'))
			await sock.disconnect()
			sock.connect().catch(() => {})
			await until(() => ws.frames >= 2)

			await startMessage(textMessage('NEXT', { from: '9990003@lid' }))
			const start = Date.now()
			const closed = sock.disconnect()
			await sleep(20)
			expect(seen).toEqual(['close'])
			finishDecryption()
			await closed
			expect(Date.now() - start).toBeLessThan(1_000)
			expect(seen).toEqual(expect.arrayContaining(['HANGS', 'NEXT']))
			expect(seen.at(-1)).toBe('close')

			await sock.disconnect()
			expect(warnings).toHaveLength(1)
		} finally {
			await teardown()
		}
	})

	it('sends a receipt when decryption finishes after reconnecting', async () => {
		const { sock, ws, seen, startMessage, finishDecryption, closed, answersTo, teardown } = await setup({
			autoConnect: false
		})
		try {
			await startMessage(textMessage('SLOW'))
			ws.drop()
			await closed()
			sock.connect().catch(() => {})
			await until(() => ws.frames >= 2)
			await sleep(5)
			finishDecryption()
			await until(() => answersTo('SLOW').length > 0)
			sock.ev.flush()
			expect(seen).toEqual(['close', 'SLOW'])
			expect(answersTo('SLOW')).toEqual(['receipt'])
		} finally {
			await teardown()
		}
	})

	it('that still hangs on the next connection does not hold back its close', async () => {
		const { sock, ws, seen, warnings, startMessage, teardown } = await setup({ autoConnect: false })
		try {
			await startMessage(textMessage('HANGS'))
			await sock.disconnect()
			sock.connect().catch(() => {})
			await until(() => ws.frames >= 2)

			const start = Date.now()
			await sock.disconnect()
			expect(Date.now() - start).toBeLessThan(1_000)
			expect(seen).toEqual(['close', 'close'])
			expect(warnings).toHaveLength(1)
		} finally {
			await teardown()
		}
	})

	it('does not hold the close back when it could not be decrypted', async () => {
		const { sock, seen, ws, teardown } = await setup({ retryRequestDelayMs: 5_000 })
		try {
			sock.signalRepository.decryptMessage = async () => {
				throw new Error('No session')
			}

			ws.emit('CB:message', textMessage('UNREADABLE'))
			await sleep(50)
			const start = Date.now()
			await sock.end(undefined)
			expect(Date.now() - start).toBeLessThan(1_000)
			expect(seen).toContain('close')
		} finally {
			await teardown()
		}
	})

	describe('a chat history with message secrets', () => {
		const { RECENT, ON_DEMAND } = proto.HistorySync.HistorySyncType
		const parent = (i: number) => ({ remoteJid: '9990002@lid', id: `parent-${i}`, fromMe: false })
		const messages = Array.from({ length: 20 }, (_, i) => ({
			message: {
				key: parent(i),
				messageTimestamp: 1700000000 + i,
				message: { conversation: 'hi', messageContextInfo: { messageSecret: Buffer.alloc(32, i) } }
			}
		}))
		const tcToken = Buffer.from('token')
		const conversation = { id: '9990002@lid', messages, tcToken, tcTokenTimestamp: 1700000000 }
		const notify = (historySyncNotification: proto.Message.IHistorySyncNotification) =>
			encodeWAMessage({
				protocolMessage: {
					type: proto.Message.ProtocolMessage.Type.HISTORY_SYNC_NOTIFICATION,
					historySyncNotification
				}
			}) as Uint8Array
		const inline = (syncType = RECENT) => ({
			syncType,
			initialHistBootstrapInlinePayload: deflateSync(
				proto.HistorySync.encode({ syncType, conversations: [conversation] }).finish()
			)
		})
		const remote = { syncType: RECENT, directPath: '/history', mediaKey: Buffer.alloc(32, 1) }
		const fromPhone = { from: '9990001@lid', recipient: '9990001@lid' }
		const receive = ({ ws }: Setup, id = 'HISTORY') =>
			ws.emit('CB:message', textMessage(id, { ...fromPhone, category: 'peer' }))
		const login = ({ sock }: Setup) => {
			sock.ev.emit('connection.update', { connection: 'open' })
			sock.ev.emit('connection.update', { receivedPendingNotifications: true })
		}

		const pending = ({ sock }: Setup) => sock.authState.creds.pendingHistoryMessages ?? []
		/** a logged in socket whose phone sends history, with what the app got of it */
		const start = async (config: Partial<UserFacingSocketConfig> = {}, notification: () => object = inline) => {
			const test = await setup(config)
			const { sock } = test
			sock.authState.creds.accountSyncCounter = 1
			sock.signalRepository.decryptMessage = async ({ ciphertext }) =>
				Buffer.from(ciphertext).toString().startsWith('HISTORY')
					? notify(notification())
					: (encodeWAMessage({ conversation: 'hi' }) as Uint8Array)
			const sizes: number[] = []
			const latest: (boolean | undefined)[] = []
			sock.ev.on('messaging-history.set', event => {
				sizes.push(event.messages.length)
				latest.push(event.isLatest)
			})
			const updates: object[] = []
			sock.ev.on('creds.update', update => updates.push(update))
			let isRead = false
			const { emit } = sock.ev
			sock.ev.emit = (event, data) => {
				const isSent = emit(event, data)
				if (event === 'messaging-history.set') isRead = true
				return isSent
			}

			/** waits until the socket has read the history, also if its event is still held back */
			const historyRead = () => until(() => isRead)
			return { ...test, sizes, latest, updates, historyRead }
		}

		type Started = Awaited<ReturnType<typeof start>>
		/** the key store doesn't save secrets until the returned function is called */
		const holdSecrets = ({ sock }: Started) => {
			let save!: () => void
			const saving = new Promise<void>(resolve => (save = resolve))
			const { set } = sock.authState.keys
			sock.authState.keys.set = async changes => {
				if (changes['message-secret']) await saving
				await set(changes)
			}

			return save
		}

		/** ends a socket in the middle of a chunk, and gives its credentials as an app would load them */
		const interrupt = async (notification?: () => object) => {
			const first = await start({}, notification)
			const { keys, creds } = first.sock.authState
			const { set } = keys
			keys.set = async changes => {
				if (changes['message-secret']) throw new Error('store is offline')
				await set(changes)
			}

			login(first)
			receive(first)
			await until(() => pending(first).length > 0)
			await sleep(20)
			await first.sock.end(undefined)
			keys.set = set
			const auth = { keys, creds: JSON.parse(JSON.stringify(creds, BufferJSON.replacer), BufferJSON.reviver) }
			return { ...first, auth }
		}

		it('is confirmed after its secrets are saved, with one update, and other messages go on meanwhile', async () => {
			const test = await start()
			const { ws, seen, sizes, updates, answersTo, sock } = test
			const save = holdSecrets(test)
			try {
				login(test)
				receive(test)
				ws.emit('CB:message', textMessage('LIVE', fromPhone))
				await until(() => seen.includes('LIVE') && sizes.length > 0)
				await sleep(20)
				expect(answersTo('HISTORY')).toEqual(['receipt'])
				expect(pending(test)).toHaveLength(1)
				expect(sock.authState.creds.processedHistoryMessages).toEqual([])
				save()
				await until(() => pending(test).length === 0)
				expect(answersTo('HISTORY')).toEqual(['receipt', 'receipt'])
				expect(sizes).toEqual([20])
				expect(updates.map(update => Object.keys(update).sort())).toEqual([
					['pendingHistoryMessages'],
					['pendingHistoryMessages', 'processedHistoryMessages']
				])
				expect((await sock.messageSecretStore.get(parent(0)))?.messageSecret).toEqual(Buffer.alloc(32, 0))
			} finally {
				save()
				await test.teardown()
			}
		})

		it('is kept before the server gets the receipt', async () => {
			const test = await start()
			const send = test.ws.send.bind(test.ws)
			const kept: number[] = []
			test.ws.send = (data, callback) => {
				kept.push(pending(test).length)
				return send(data, callback)
			}

			try {
				login(test)
				kept.length = 0
				receive(test)
				await until(() => test.answersTo('HISTORY').length === 2)
				expect(kept[0]).toBe(1)
			} finally {
				await test.teardown()
			}
		})

		it('is finished by the next socket, which does not repeat the notification', async () => {
			const first = await interrupt()
			const next = await start({ auth: first.auth })
			try {
				expect(next.sizes).toEqual([])
				login(next)
				await until(() => pending(next).length === 0)
				expect(next.sizes).toEqual([20])
				expect(next.latest).toEqual([true])
				expect(next.answersTo('HISTORY')).toEqual(['receipt'])
				expect(next.seen).not.toContain('HISTORY')
				expect(next.sock.authState.creds.processedHistoryMessages).toHaveLength(1)
				expect((await next.sock.messageSecretStore.get(parent(7)))?.messageSecret).toEqual(Buffer.alloc(32, 7))
			} finally {
				await next.teardown()
				await first.teardown()
			}
		})

		it('is finished too when the end of the offline messages is reported before the login', async () => {
			const first = await interrupt()
			const next = await start({ auth: first.auth })
			try {
				next.sock.ev.emit('connection.update', { receivedPendingNotifications: true })
				await sleep(20)
				expect(next.sizes).toEqual([])
				next.sock.ev.emit('connection.update', { connection: 'open' })
				await until(() => pending(next).length === 0)
				expect(next.sizes).toEqual([20])
			} finally {
				await next.teardown()
				await first.teardown()
			}
		})

		it('is not finished by other events while its own is held back', async () => {
			const test = await start()
			const { sock, sizes, answersTo } = test
			const { flush } = sock.ev
			// the events of a message go out after it, unless something else holds them
			sock.ev.flush = () => false
			try {
				login(test)
				sock.ev.buffer()
				receive(test)
				await test.historyRead()
				sock.ev.emit('messaging-history.set', { chats: [], contacts: [], messages: [] })
				await sleep(20)
				expect(sizes).toEqual([])
				expect(answersTo('HISTORY')).toEqual(['receipt'])
				expect(pending(test)).toHaveLength(1)
				flush()
				await until(() => pending(test).length === 0)
				expect(sizes).toEqual([20])
			} finally {
				sock.ev.flush = flush
				await test.teardown()
			}
		})

		it('is finished once an answer to a request sends it, while the answer is still held back', async () => {
			const test = await start()
			const { sock, sizes, answersTo } = test
			const { flush } = sock.ev
			sock.ev.flush = () => false
			const receipts: number[] = []
			sock.ev.on('messaging-history.set', () => receipts.push(answersTo('HISTORY').length))
			try {
				login(test)
				sock.ev.buffer()
				receive(test)
				await test.historyRead()
				expect(sizes).toEqual([])
				sock.ev.emit('messaging-history.set', {
					chats: [],
					contacts: [],
					messages: [],
					syncType: ON_DEMAND,
					peerDataRequestSessionId: 'request'
				})
				expect(sizes).toEqual([20])
				await until(() => pending(test).length === 0)
				// the second receipt says that the app has the history
				expect(receipts).toEqual([1])
				expect(answersTo('HISTORY')).toEqual(['receipt', 'receipt'])
				expect(sock.authState.creds.processedHistoryMessages).toHaveLength(1)
				expect(sizes).toEqual([20])
				flush()
				expect(sizes).toEqual([20, 0])
			} finally {
				sock.ev.flush = flush
				await test.teardown()
			}
		})

		it('that answers a request is not finished by the older history it sends', async () => {
			const test = await start({}, () => ({ ...inline(ON_DEMAND), peerDataRequestSessionId: 'request' }))
			const { sock, sizes, answersTo } = test
			const { flush } = sock.ev
			sock.ev.flush = () => false
			sock.ev.on('messaging-history.set', () => {
				throw new Error('listener failed')
			})
			try {
				login(test)
				sock.ev.buffer()
				sock.ev.emit('messaging-history.set', { chats: [], contacts: [], messages: [], syncType: RECENT })
				receive(test)
				await until(() => sizes.length > 0)
				await sleep(30)
				expect(sizes).toEqual([0])
				expect(answersTo('HISTORY')).toEqual(['receipt'])
				expect(pending(test)).toHaveLength(1)
				expect(flush).toThrow('listener failed')
				await until(() => pending(test).length === 0)
				expect(sizes).toEqual([0, 20])
				expect(answersTo('HISTORY')).toEqual(['receipt', 'receipt'])
			} finally {
				sock.ev.flush = flush
				await test.teardown()
			}
		})

		it('stays when the held events are thrown away', async () => {
			const test = await start()
			const { flush } = test.sock.ev
			test.sock.ev.flush = () => false
			try {
				login(test)
				test.sock.ev.buffer()
				receive(test)
				await test.historyRead()
				test.sock.ev.destroy()
				await sleep(20)
				expect(pending(test)).toHaveLength(1)
				expect(test.answersTo('HISTORY')).toEqual(['receipt'])
			} finally {
				test.sock.ev.flush = flush
				await test.teardown()
			}
		})

		it.each([
			['before', true],
			['while', false]
		])('gets its receipt after the next login of the same socket: saved %s it connects', async (_, isEarly) => {
			const test = await start({ autoConnect: false })
			const { sock, ws, sizes, answersTo } = test
			const save = holdSecrets(test)
			try {
				login(test)
				receive(test)
				await until(() => sizes.length > 0)
				await sock.disconnect()
				if (isEarly) save()
				ws.frames = 0
				sock.connect().catch(() => {})
				await until(() => ws.frames >= 2)
				save()
				await until(() => sock.authState.creds.processedHistoryMessages.length > 0)
				await sleep(20)
				expect(answersTo('HISTORY')).toEqual(['receipt'])
				expect(pending(test)).toHaveLength(1)
				login(test)
				await until(() => pending(test).length === 0)
				expect(answersTo('HISTORY')).toEqual(['receipt', 'receipt'])
				expect(sizes).toEqual([20])
				expect(sock.authState.creds.processedHistoryMessages).toHaveLength(1)
			} finally {
				save()
				await test.teardown()
			}
		})

		it('retries a secret write that fails after a reconnect of the same socket', async () => {
			const test = await start({ autoConnect: false })
			const { sock, ws } = test
			const { set } = sock.authState.keys
			let attempts = 0
			sock.authState.keys.set = async changes => {
				if (changes['message-secret'] && ++attempts === 1) throw new Error('temporarily offline')
				await set(changes)
			}

			try {
				login(test)
				await sock.disconnect()
				ws.frames = 0
				sock.connect().catch(() => {})
				await until(() => ws.frames >= 2)
				login(test)
				receive(test)
				await until(() => attempts > 0)
				await until(() => pending(test).length === 0)
				expect(attempts).toBe(2)
				expect(test.sizes).toEqual([20])
			} finally {
				await test.teardown()
			}
		})

		it('stays when its receipt fails, and only the next login sends that again', async () => {
			const test = await start()
			const { ws, sizes, answersTo } = test
			const send = ws.send.bind(ws)
			let tries = 0
			ws.send = (async (data: Uint8Array, callback?: (err?: Error) => void) => {
				const { attrs } = await decodeBinaryNode(Buffer.from(data))
				if (attrs.type !== 'hist_sync') return send(data, callback)
				tries++
				callback?.(new Error('not writable'))
			}) as never
			try {
				login(test)
				receive(test)
				await until(() => tries > 0)
				await sleep(50)
				expect(tries).toBe(1)
				expect(pending(test)).toHaveLength(1)
				ws.send = send
				login(test)
				await until(() => pending(test).length === 0)
				expect(answersTo('HISTORY')).toEqual(['receipt', 'receipt'])
				expect(sizes).toEqual([20])
			} finally {
				ws.send = send
				await test.teardown()
			}
		})

		it('only gets its receipt from the next socket when the app has it already', async () => {
			const first = await interrupt()
			const [entry] = first.auth.creds.pendingHistoryMessages
			first.auth.creds.processedHistoryMessages = [{ key: entry.key, messageTimestamp: entry.messageTimestamp }]
			const next = await start({ auth: first.auth })
			try {
				login(next)
				await until(() => pending(next).length === 0)
				expect(next.answersTo('HISTORY')).toEqual(['receipt'])
				expect(next.sizes).toEqual([])
				expect(next.sock.authState.creds.processedHistoryMessages).toHaveLength(1)
			} finally {
				await next.teardown()
				await first.teardown()
			}
		})

		it('is started again on the next login when it failed, at most three times', async () => {
			const test = await start({}, () => remote)
			const download = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => {
				throw new Error('gone')
			})
			try {
				login(test)
				receive(test)
				for (let starts = 1; starts <= 3; starts++) {
					await until(() => download.mock.calls.length === starts)
					await sleep(20)
					expect(pending(test)).toMatchObject([{ starts }])
					login(test)
				}

				await sleep(20)
				expect(download).toHaveBeenCalledTimes(3)
				expect(pending(test)).toEqual([])
			} finally {
				download.mockRestore()
				await test.teardown()
			}
		})

		it.each([
			['', '15550000009:1@s.whatsapp.net'],
			[' whose number is the same as the LID', '9990001:1@s.whatsapp.net']
		])('is not taken over by another account%s', async (_, id) => {
			const first = await interrupt()
			first.auth.creds.me = { id, lid: '9990009:1@lid', name: 'Other' }
			const next = await start({ auth: first.auth })
			try {
				login(next)
				await sleep(50)
				expect(next.sizes).toEqual([])
				expect(pending(next)).toEqual([])
			} finally {
				await next.teardown()
				await first.teardown()
			}
		})

		it('asks the app about a chunk once', async () => {
			const asked: unknown[] = []
			const shouldSyncHistoryMessage = ({ directPath }: proto.Message.IHistorySyncNotification) =>
				!directPath || asked.push(1) === 1
			const test = await start({ shouldSyncHistoryMessage }, () => remote)
			const download = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => {
				throw new Error('gone')
			})
			try {
				login(test)
				receive(test)
				await until(() => download.mock.calls.length === 1)
				await sleep(20)
				login(test)
				await until(() => download.mock.calls.length === 2)
				expect(asked).toHaveLength(1)
			} finally {
				download.mockRestore()
				await test.teardown()
			}
		})

		it('is started again after its download failed, although it was repeated and the settings failed before', async () => {
			const test = await start({}, () => remote)
			const { creds, keys } = test.sock.authState
			// the first sync, which reads the settings while the chunk is processed
			creds.accountSyncCounter = 0
			const { get } = keys
			let failures = 0
			keys.get = async (type, ids) => {
				if (type !== 'app-state-sync-version') return get(type, ids)
				failures++
				throw new Error('store is offline')
			}

			let fail!: (err: Error) => void
			const download = jest
				.spyOn(globalThis, 'fetch')
				.mockImplementation(() => new Promise((_, reject) => (fail = reject)))
			try {
				login(test)
				receive(test)
				await until(() => failures > 0 && download.mock.calls.length === 1)
				await sleep(20)
				receive(test)
				await sleep(150)
				expect(test.answersTo('HISTORY')).toEqual(['receipt', 'receipt'])
				expect(pending(test)).toMatchObject([{ starts: 1 }])
				fail(new Error('gone'))
				await sleep(20)
				expect(pending(test)).toHaveLength(1)
				creds.accountSyncCounter = 1
				login(test)
				await until(() => download.mock.calls.length === 2)
				expect(pending(test)).toMatchObject([{ starts: 2 }])
			} finally {
				download.mockRestore()
				await test.teardown()
			}
		})

		it('is neither kept nor confirmed when it could not be decrypted', async () => {
			const test = await start()
			test.sock.signalRepository.decryptMessage = async () => {
				throw new Error('the session could not be saved')
			}

			try {
				login(test)
				receive(test)
				await until(() => test.seen.includes('HISTORY'))
				await sleep(20)
				expect(test.answersTo('HISTORY')).toEqual(['receipt'])
				expect(test.updates).toEqual([])
			} finally {
				await test.teardown()
			}
		})

		it('stays when another socket with the same credentials starts and finishes a chunk of its own', async () => {
			const first = await start()
			const { creds, keys } = first.sock.authState
			// a store object of its own, so only the first one waits for its secrets
			const other = await start({ auth: { creds, keys: { ...keys } } })
			const save = holdSecrets(first)
			try {
				login(first)
				receive(first, 'HISTORY-1')
				await until(() => first.sizes.length === 1)
				other.sock.ev.emit('connection.update', { connection: 'open' })
				receive(other, 'HISTORY-2')
				await until(() => other.answersTo('HISTORY-2').length === 2)
				await sleep(20)
				expect(pending(first).map(({ key }) => key.id)).toEqual(['HISTORY-1'])
				expect(first.latest).toEqual([true])
				expect(other.latest).toEqual([false])
				save()
				await until(() => pending(first).length === 0)
				expect(creds.processedHistoryMessages.map(({ key }) => key.id)).toEqual(['HISTORY-2', 'HISTORY-1'])
			} finally {
				save()
				await other.teardown()
				await first.teardown()
			}
		})

		it('is confirmed at once and not kept when the app does not want it', async () => {
			const test = await start({ shouldSyncHistoryMessage: () => false })
			try {
				login(test)
				receive(test)
				await until(() => test.answersTo('HISTORY').length === 2)
				await sleep(20)
				expect(test.sizes).toEqual([])
				expect(test.updates).toEqual([])
			} finally {
				await test.teardown()
			}
		})

		it('is confirmed again and not processed again when the phone repeats it', async () => {
			const test = await start()
			try {
				login(test)
				for (let i = 1; i <= 2; i++) {
					receive(test)
					await until(() => test.answersTo('HISTORY').length === 2 * i && pending(test).length === 0)
				}

				expect(test.sizes).toEqual([20])
				expect(test.sock.authState.creds.processedHistoryMessages).toHaveLength(1)
			} finally {
				await test.teardown()
			}
		})

		it('keeps chunks that run at the same time apart, and only the first is the latest', async () => {
			const test = await start()
			const save = holdSecrets(test)
			try {
				login(test)
				receive(test, 'HISTORY-1')
				await until(() => test.sizes.length === 1)
				receive(test, 'HISTORY-2')
				await until(() => test.sizes.length === 2)
				expect(test.latest).toEqual([true, false])
				expect(pending(test).map(({ key }) => key.id)).toEqual(['HISTORY-1', 'HISTORY-2'])
				save()
				await until(() => pending(test).length === 0)
				const { processedHistoryMessages } = test.sock.authState.creds
				expect(processedHistoryMessages.map(({ key }) => key.id).sort()).toEqual(['HISTORY-1', 'HISTORY-2'])
			} finally {
				save()
				await test.teardown()
			}
		})

		it('is kept when the app asked for it, without counting as part of the first sync', async () => {
			const first = await interrupt(() => inline(ON_DEMAND))
			const next = await start({ auth: first.auth })
			try {
				login(next)
				await until(() => pending(next).length === 0)
				expect(next.sizes).toEqual([20])
				expect(next.sock.authState.creds.processedHistoryMessages).toEqual([])
			} finally {
				await next.teardown()
				await first.teardown()
			}
		})

		it('is processed but not kept when the notification is too large for the credentials', async () => {
			const test = await start({}, () => ({ ...inline(), encHandle: 'x'.repeat(64 * 1024) }))
			try {
				login(test)
				receive(test)
				await until(() => test.answersTo('HISTORY').length === 2)
				await sleep(20)
				expect(test.sizes).toEqual([20])
				expect(test.updates.map(update => Object.keys(update))).toEqual([['processedHistoryMessages']])
			} finally {
				await test.teardown()
			}
		})

		it.each(['new', 'resumed'])('goes nowhere once a logout was sent: a %s chunk', async kind => {
			const first = kind === 'resumed' ? await interrupt(() => remote) : undefined
			const test = await start({ ...(first && { auth: first.auth }), autoConnect: false }, () => remote)
			let answer!: (response: Response) => void
			const download = jest
				.spyOn(globalThis, 'fetch')
				.mockImplementation(() => new Promise(resolve => (answer = resolve)))
			const errors: unknown[] = []
			test.sock.ev.on('messaging-history.error', error => errors.push(error))
			try {
				if (first) {
					// a second one must not start either
					const [entry] = pending(test)
					pending(test).push({ ...entry!, key: { ...entry!.key, id: 'HISTORY-2' } })
				}

				login(test)
				if (!first) receive(test)
				await until(() => download.mock.calls.length > 0)
				const updates = test.updates.length
				await test.sock.logout()
				answer(new Response(null, { status: 410 }))
				await sleep(30)
				expect(errors).toEqual([])
				expect(test.sizes).toEqual([])
				expect(test.updates.slice(updates)).toEqual([{ pendingHistoryMessages: [] }])
				expect(download).toHaveBeenCalledTimes(1)
			} finally {
				download.mockRestore()
				await test.teardown()
				await first?.teardown()
			}
		})

		it.each(['during', 'before'])('finishes a chunk received %s a failed logout', async timing => {
			const test = await start()
			const { sock, ws, sizes, answersTo } = test
			const save = holdSecrets(test)
			const send = ws.send.bind(ws)
			let fail!: () => void
			try {
				login(test)
				if (timing === 'before') {
					receive(test)
					await until(() => sizes.length > 0)
				}

				ws.send = (_, callback) => {
					ws.send = send
					fail = () => callback?.(new Error('not writable'))
					return true
				}

				const logout = sock.logout()
				await until(() => !!fail)
				if (timing === 'during') receive(test)
				await until(() => answersTo('HISTORY').length === 1)
				fail()
				await expect(logout).rejects.toThrow()
				save()
				await until(() => answersTo('HISTORY').length === 2)
				expect(sizes).toEqual([20])
				expect(pending(test)).toEqual([])
				expect(test.updates).toHaveLength(2)
			} finally {
				save()
				ws.send = send
				await test.teardown()
			}
		})

		it('clears unfinished chunks only once logout succeeds', async () => {
			const test = await start()
			const save = holdSecrets(test)
			try {
				login(test)
				receive(test)
				await until(() => test.sizes.length > 0)
				expect(pending(test)).toHaveLength(1)
				await test.sock.logout()
				await until(() => test.seen.includes('close'))
				expect(pending(test)).toEqual([])
				expect(test.updates).toEqual([expect.anything(), { pendingHistoryMessages: [] }])
			} finally {
				save()
				await test.teardown()
			}
		})

		it('does not answer a second logout with the success of the first', async () => {
			const test = await start()
			try {
				login(test)
				await test.sock.logout()
				await until(() => test.seen.includes('close'))
				await expect(test.sock.logout()).rejects.toThrow('Connection Closed')
			} finally {
				await test.teardown()
			}
		})

		it('still processes new history when sending the logout fails', async () => {
			const test = await start()
			const send = test.ws.send.bind(test.ws)
			try {
				login(test)
				test.ws.send = (_, callback) => {
					callback?.(new Error('not writable'))
					return true
				}

				await expect(test.sock.logout()).rejects.toThrow()
				test.ws.send = send
				receive(test)
				await until(() => test.sizes.length > 0)
				expect(test.sizes).toEqual([20])
			} finally {
				test.ws.send = send
				await test.teardown()
			}
		})

		it('is not confirmed when a logout was sent while its secrets are saved', async () => {
			const test = await start()
			const save = holdSecrets(test)
			try {
				login(test)
				receive(test)
				await until(() => test.sizes.length > 0)
				const updates = test.updates.length
				await test.sock.logout()
				save()
				await sleep(30)
				expect(test.answersTo('HISTORY')).toEqual(['receipt'])
				expect(test.updates.slice(updates)).toEqual([{ pendingHistoryMessages: [] }])
			} finally {
				save()
				await test.teardown()
			}
		})

		it('costs a login and other messages nothing, also with credentials that lack the list', async () => {
			const test = await start()
			try {
				const { creds } = test.sock.authState
				expect('pendingHistoryMessages' in creds).toBe(false)
				const calls = test.storeCalls.length
				login(test)
				await sleep(20)
				expect(test.storeCalls).toHaveLength(calls)
				test.ws.emit('CB:message', textMessage('LIVE', fromPhone))
				await until(() => test.seen.includes('LIVE'))
				expect(test.updates).toEqual([])
				expect('pendingHistoryMessages' in creds).toBe(false)
			} finally {
				await test.teardown()
			}
		})
	})

	it('does not hold the close back while a chat history is downloaded', async () => {
		const { sock, seen, ws, teardown } = await setup()
		const download = jest.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise(() => {}))
		try {
			sock.signalRepository.decryptMessage = async () =>
				encodeWAMessage({
					protocolMessage: {
						type: proto.Message.ProtocolMessage.Type.HISTORY_SYNC_NOTIFICATION,
						historySyncNotification: {
							syncType: proto.HistorySync.HistorySyncType.RECENT,
							directPath: '/history',
							mediaKey: Buffer.alloc(32, 1)
						}
					}
				}) as Uint8Array

			ws.emit('CB:message', textMessage('HISTORY', { from: '9990001@lid', recipient: '9990001@lid' }))
			await until(() => download.mock.calls.length > 0)
			const start = Date.now()
			await sock.end(undefined)
			expect(Date.now() - start).toBeLessThan(1_000)
			expect(seen).toContain('close')
		} finally {
			download.mockRestore()
			await teardown()
		}
	})

	it('does not hold the close back when it waits for an answer of the server', async () => {
		const { sock, seen, ws, teardown } = await setup()
		try {
			sock.signalRepository.decryptMessage = async () => {
				await sock.query({ tag: 'iq', attrs: { type: 'get', to: '@s.whatsapp.net' } }).catch(() => {})
				return encodeWAMessage({ conversation: 'hi' }) as Uint8Array
			}

			ws.emit('CB:message', textMessage('ASKS'))
			await sleep(20)
			const start = Date.now()
			await sock.end(undefined)
			expect(Date.now() - start).toBeLessThan(1_000)
			expect(seen).toEqual(['ASKS', 'close'])
		} finally {
			await teardown()
		}
	})
})

describe('a socket that is ended by a listener of messages', () => {
	it.each<[string, (sock: Setup['sock'], end: () => Promise<void>) => void]>([
		['ev.on()', (sock, end) => sock.ev.on('messages.upsert', end)],
		[
			'ev.process()',
			(sock, end) =>
				sock.ev.process(async events => {
					if (events['messages.upsert']) await end()
				})
		]
	])('does not wait for itself: %s', async (_, listen) => {
		for (const how of ['end', 'logout'] as const) {
			const { sock, seen, warnings, startMessage, finishDecryption, closed, teardown } = await setup()
			try {
				let isEnded = false
				listen(sock, async () => {
					await sock[how](undefined)
					isEnded = true
				})
				await startMessage(textMessage('LAST'))
				finishDecryption()
				const start = Date.now()
				await closed()
				await until(() => isEnded)
				expect(Date.now() - start).toBeLessThan(1_000)
				expect(seen).toEqual(['LAST', 'close'])
				expect(warnings).toEqual([])
			} finally {
				await teardown()
			}
		}
	})
})

describe('a message that is not being processed yet when the connection ends', () => {
	it('is neither decrypted nor answered, and is read when the same socket gets it again', async () => {
		const { sock, ws, seen, decrypted, answersTo, startMessage, finishDecryption, closed, teardown } = await setup({
			autoConnect: false
		})
		try {
			await startMessage(textMessage('FIRST'))
			ws.emit('CB:message', textMessage('WAITS'))
			await sleep(20)
			void sock.disconnect()
			await sleep(20)
			finishDecryption()
			await closed()
			await sleep(20)
			expect(seen).toEqual(['FIRST', 'close'])
			expect(decrypted).toEqual(['FIRST'])
			expect(answersTo('WAITS')).toEqual([])

			sock.connect().catch(() => {})
			await until(() => ws.frames >= 2)
			await sleep(5)
			sock.ev.flush()
			ws.emit('CB:message', textMessage('WAITS'))
			await until(() => seen.length === 3)
			await until(() => answersTo('WAITS').length > 0)
			expect(seen[2]).toBe('WAITS')
			expect(answersTo('WAITS')).toEqual(['receipt'])
		} finally {
			await teardown()
		}
	})

	it('is still read after a logout, as the server does not send it again', async () => {
		const { sock, ws, seen, startMessage, finishDecryption, closed, teardown } = await setup({ autoConnect: false })
		try {
			await startMessage(textMessage('FIRST'))
			ws.emit('CB:message', textMessage('WAITS'))
			await sleep(20)
			void sock.logout()
			await sleep(20)
			finishDecryption()
			await closed()
			await until(() => seen.length === 3)
			expect(seen).toEqual(['FIRST', 'close', 'WAITS'])
		} finally {
			await teardown()
		}
	})

	it('is still read after a logout, even if the same socket has connected and disconnected again since', async () => {
		const { sock, ws, seen, startMessage, finishDecryption, teardown } = await setup({ autoConnect: false })
		try {
			await startMessage(textMessage('HANGS'))
			ws.emit('CB:message', textMessage('WAITS'))
			await sleep(20)
			await sock.logout()

			ws.frames = 0
			sock.connect().catch(() => {})
			await until(() => ws.frames >= 2)
			await sleep(5)
			await sock.disconnect()
			finishDecryption()
			await sleep(50)
			sock.ev.flush()
			expect(seen).toEqual(['close', 'close', 'HANGS', 'WAITS'])
		} finally {
			await teardown()
		}
	})

	it('is neither read nor written after a logout that destroys the socket, as nobody would get it', async () => {
		const { sock, ws, seen, decrypted, storeCalls, startMessage, finishDecryption, closed, teardown } = await setup()
		try {
			await startMessage(textMessage('FIRST'))
			ws.emit('CB:message', textMessage('WAITS'))
			await sleep(20)
			void sock.logout()
			await sleep(20)
			finishDecryption()
			await closed()
			storeCalls.length = 0
			await sleep(50)
			expect(seen).toEqual(['FIRST', 'close'])
			expect(decrypted).toEqual(['FIRST'])
			expect(storeCalls).toEqual([])
		} finally {
			await teardown()
		}
	})

	it('is read and answered when the same socket connects again after a logout', async () => {
		const { sock, ws, seen, answersTo, finishDecryption, teardown } = await setup({ autoConnect: false })
		try {
			finishDecryption()
			await sock.logout()
			ws.frames = 0
			sock.connect().catch(() => {})
			await until(() => ws.frames >= 2)
			await sleep(5)
			sock.ev.flush()
			ws.emit('CB:message', textMessage('NEW'))
			await until(() => answersTo('NEW').length > 0)
			expect(answersTo('NEW')).toEqual(['receipt'])
			await until(() => seen.length === 2)
			expect(seen).toEqual(['close', 'NEW'])
		} finally {
			await teardown()
		}
	})

	it('is left alone when its turn only comes on the next connection', async () => {
		const { sock, ws, seen, decrypted, startMessage, finishDecryption, teardown } = await setup({ autoConnect: false })
		try {
			await startMessage(textMessage('HANGS'))
			ws.emit('CB:message', textMessage('OLD-COPY'))
			await sleep(20)
			await sock.disconnect()
			sock.connect().catch(() => {})
			await until(() => ws.frames >= 2)
			await sleep(5)
			finishDecryption()
			await sleep(30)
			sock.ev.flush()
			expect(decrypted).toEqual(['HANGS'])
			expect(seen).toEqual(['close', 'HANGS'])
		} finally {
			await teardown()
		}
	})

	it('is still read when it is a channel post, as the server may not send it again', async () => {
		const { sock, ws, seen, teardown } = await setup({ autoConnect: false })
		const channel = '120363000000000001@newsletter'
		let finishEarlier!: () => void
		const earlier = new Promise<void>(resolve => (finishEarlier = resolve))
		try {
			void sock.messageMutex.mutex(channel, () => earlier)
			ws.emit('CB:message', {
				tag: 'message',
				attrs: { id: 'POST', from: channel, type: 'text', t: '1700000000', server_id: '100' },
				content: [{ tag: 'plaintext', attrs: {}, content: encodeWAMessage({ conversation: 'hi' }) }]
			})
			await sleep(20)
			await sock.disconnect()
			sock.connect().catch(() => {})
			await until(() => ws.frames >= 2)
			await sleep(5)
			finishEarlier()
			await sleep(30)
			sock.ev.flush()
			expect(seen).toEqual(['close', 'POST'])
		} finally {
			finishEarlier()
			await teardown()
		}
	})

	it('is left alone when the numbers of its chat are only saved on the next connection', async () => {
		const { sock, ws, seen, decrypted, finishDecryption, teardown } = await setup({ autoConnect: false })
		let finishMigration!: () => void
		const migrated = new Promise<void>(resolve => (finishMigration = resolve))
		const migrateSession = jest.fn(async () => {
			await migrated
			return { migrated: 0, skipped: 0, total: 0 }
		})
		sock.signalRepository.migrateSession = migrateSession
		finishDecryption()
		const message = textMessage('MAPS', { sender_pn: '15550000002@s.whatsapp.net' })
		try {
			ws.emit('CB:message', message)
			await until(() => migrateSession.mock.calls.length > 0)
			await sock.disconnect()
			sock.connect().catch(() => {})
			await until(() => ws.frames >= 2)
			await sleep(5)
			finishMigration()
			await sleep(30)
			sock.ev.flush()
			expect(decrypted).toEqual([])
			expect(seen).toEqual(['close'])

			ws.emit('CB:message', message)
			await until(() => seen.length === 2)
			expect(seen).toEqual(['close', 'MAPS'])
			expect(decrypted).toEqual(['MAPS'])
		} finally {
			finishMigration()
			await teardown()
		}
	})

	it('is not decrypted when it is only unpacked after the end', async () => {
		const { sock, ws, decrypted, teardown } = await setup()
		try {
			await sock.end(undefined)
			ws.emit('CB:message', textMessage('LATE'))
			await sleep(30)
			expect(decrypted).toEqual([])
		} finally {
			await teardown()
		}
	})
})

describe('a bot reply whose original message is still looked up after a logout', () => {
	it('reaches the app, even if the same socket has connected and disconnected again since', async () => {
		const fixture = new URL('../../../../core/test/fixtures/message-secret-kat.json', import.meta.url)
		const vector = JSON.parse(readFileSync(fixture, 'utf8')).bot.find(
			({ name }: { name: string }) => name === 'bot-reply-pn'
		)
		let findOriginal!: () => void
		const found = new Promise<void>(resolve => (findOriginal = resolve))
		const getMessage = jest.fn(async () => {
			await found
			return { messageContextInfo: { messageSecret: Buffer.from(vector.secret, 'hex') } }
		})
		const { sock, ws, seen, teardown } = await setup({ autoConnect: false, getMessage })
		try {
			ws.emit('CB:message', {
				tag: 'message',
				attrs: { id: vector.msgId, from: '867051314767696@bot', type: 'text', t: '1700000000' },
				content: [
					{ tag: 'meta', attrs: { target_id: 'ASKED', target_sender_jid: vector.targetSender } },
					{ tag: 'enc', attrs: { type: 'msmsg', v: '2' }, content: Buffer.from(vector.envelope, 'hex') }
				]
			})
			await until(() => getMessage.mock.calls.length > 0)
			await sock.logout()

			ws.frames = 0
			sock.connect().catch(() => {})
			await until(() => ws.frames >= 2)
			await sleep(5)
			await sock.disconnect()
			findOriginal()
			await sleep(50)
			sock.ev.flush()
			expect(seen).toEqual(['close', 'close', vector.msgId])
		} finally {
			findOriginal()
			await teardown()
		}
	})
})

describe('a request to the phone that is planned when the connection ends', () => {
	afterEach(() => {
		jest.useRealTimers()
	})

	const isClosed = { output: { statusCode: DisconnectReason.connectionClosed } }
	const kinds: [string, BinaryNode][] = [
		['could not be read', textMessage('LOST')],
		['came without its content', { ...textMessage('LOST'), content: [{ tag: 'unavailable', attrs: {} }] }]
	]

	const setupPhone = async (config: Partial<UserFacingSocketConfig> = {}) => {
		const { sock, ws, seen, warnings, answersTo, teardown } = await setup({ autoConnect: false, ...config })
		sock.signalRepository.validateSession = async () => ({ exists: true })
		sock.signalRepository.decryptMessage = async () => {
			throw new Error('Bad MAC')
		}

		let encrypted = 0
		sock.signalRepository.encryptMessage = async () => {
			encrypted++
			return { type: 'msg', ciphertext: Buffer.from('request') }
		}

		const login = () => ws.emit('CB:success', { tag: 'success', attrs: { t: '1700000000', lid: '9990001:1@lid' } })
		login()
		jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] })
		const pass = (ms: number) => jest.advanceTimersByTimeAsync(ms)
		return {
			sock,
			warnings,
			encrypted: () => encrypted,
			requests: () => ws.sent.filter(({ tag, attrs }) => tag === 'message' && attrs.category === 'peer').length,
			pass,
			login,
			receive: async (node: BinaryNode, at = Date.now()) => {
				const t = `${Math.floor(at / 1000)}`
				const answers = answersTo(node.attrs.id!).length
				ws.emit('CB:message', { ...node, attrs: { ...node.attrs, t } })
				await pass(500)
				// the keys are in real files, and this clock doesn't wait for those
				for (let turn = 0; turn < 100_000 && answersTo(node.attrs.id!).length === answers; turn++) {
					await new Promise(resolve => setImmediate(resolve))
				}
			},
			drop: async () => {
				ws.drop()
				await pass(100)
				expect(seen.at(-1)).toBe('close')
			},
			connect: async () => {
				sock.connect().catch(() => {})
				await pass(100)
				expect(ws.isOpen).toBe(true)
			},
			teardown: async () => {
				jest.useRealTimers()
				await teardown()
			}
		}
	}

	it.each(kinds)('is left out while there is none, and a later one asks for a message that %s', async (_, node) => {
		const { encrypted, requests, warnings, pass, login, receive, drop, connect, teardown } = await setupPhone()
		try {
			await receive(node)
			await drop()
			await pass(6_000)
			expect([encrypted(), requests()]).toEqual([0, 0])
			expect(warnings.filter(([, text]) => `${text}`.includes('phone') || `${text}`.includes('placeholder'))).toEqual(
				[]
			)

			await connect()
			login()
			await receive(node)
			await pass(6_000)
			expect([encrypted(), requests()]).toEqual([1, 1])
		} finally {
			await teardown()
		}
	})

	it.each(kinds)('goes out on the next one if that is there in time, for a message that %s', async (_, node) => {
		const { encrypted, requests, pass, login, receive, drop, connect, teardown } = await setupPhone()
		try {
			await receive(node)
			await drop()
			await connect()
			login()
			await pass(6_000)
			expect([encrypted(), requests()]).toEqual([1, 1])
		} finally {
			await teardown()
		}
	})

	it.each(kinds)('is left out while the next one still logs in, for a message that %s', async (_, node) => {
		const { encrypted, pass, receive, drop, connect, teardown } = await setupPhone()
		try {
			await receive(node)
			await drop()
			await connect()
			await pass(6_000)
			expect(encrypted()).toBe(0)
		} finally {
			await teardown()
		}
	})

	it.each(kinds)('uses no key when it ends while the request is made, for a message that %s', async (_, node) => {
		let goOn: (() => void) | undefined
		const { encrypted, requests, pass, login, receive, drop, connect, teardown } = await setupPhone({
			async patchMessageBeforeSending(message) {
				if (!goOn) await new Promise<void>(resolve => (goOn = resolve))
				return message
			}
		})
		try {
			await receive(node)
			await pass(6_000)
			expect(goOn).toBeDefined()
			await drop()
			goOn!()
			await pass(100)
			expect([encrypted(), requests()]).toEqual([0, 0])

			await connect()
			login()
			await receive(node)
			await pass(6_000)
			expect([encrypted(), requests()]).toEqual([1, 1])
		} finally {
			await teardown()
		}
	})

	it('is still made later when the message was too old for it in between', async () => {
		const { sock, encrypted, pass, login, receive, drop, connect, teardown } = await setupPhone()
		const node = textMessage('LOST')
		const now = Date.now()
		try {
			await receive(node)
			await drop()
			await pass(6_000)
			await connect()
			login()

			const limit = sock.serverProps.placeholderMessageResendMaxDays
			sock.serverProps.placeholderMessageResendMaxDays = 0
			await receive(node, now - 60_000)
			await pass(6_000)
			expect(encrypted()).toBe(0)
			sock.serverProps.placeholderMessageResendMaxDays = limit
			await receive(node, now - 60_000)
			await pass(6_000)
			expect(encrypted()).toBe(1)
		} finally {
			await teardown()
		}
	})

	it('is left out while the old one still closes', async () => {
		const { sock, encrypted, pass, receive, teardown } = await setupPhone()
		const ws = sock.ws as unknown as FakeSocketClient
		let finishClose!: () => void
		const isOver = new Promise<void>(resolve => (finishClose = resolve))
		ws.close = async () => {
			ws.open = false
			await isOver
		}

		try {
			await receive(textMessage('LOST'))
			void sock.disconnect()
			await pass(6_000)
			expect(encrypted()).toBe(0)
		} finally {
			finishClose()
			await teardown()
		}
	})

	it('is not cancelled by the time limit of an earlier one that was cancelled', async () => {
		let goOn: (() => void) | undefined
		const { sock, pass, drop, connect, login, encrypted, requests, teardown } = await setupPhone({
			async patchMessageBeforeSending(message) {
				if (!goOn) await new Promise<void>(resolve => (goOn = resolve))
				return message
			}
		})
		const key = { remoteJid: '9990002@lid', id: 'LOST', fromMe: false }
		try {
			const first = sock.requestPlaceholderResend(key).catch(() => 'closed')
			await pass(2500)
			expect(goOn).toBeDefined()
			await drop()
			goOn!()
			await pass(100)
			expect(await first).toBe('closed')
			await connect()
			login()
			await pass(6000)
			const second = sock.requestPlaceholderResend(key)
			await pass(3000)
			expect(await second).not.toBe('RESOLVED')
			expect([encrypted(), requests()]).toEqual([1, 1])
		} finally {
			await teardown()
		}
	})

	it('fails as before when the app makes it, but without using a key', async () => {
		const { sock, encrypted, pass, drop, teardown } = await setupPhone()
		try {
			await drop()
			const request = expect(sock.requestPlaceholderResend({ remoteJid: '9990002@lid', id: 'LOST' })).rejects
			const failed = request.toMatchObject(isClosed)
			await pass(3_000)
			await failed
			expect(encrypted()).toBe(0)
		} finally {
			await teardown()
		}
	})
})

describe('the end of a connection without a message', () => {
	it.each([true, false])('is reported at once (logged in: %s)', async isLoggedIn => {
		const { sock, seen, teardown } = await setup()
		try {
			if (!isLoggedIn) sock.authState.creds.me = undefined
			void sock.end(undefined)
			await new Promise(resolve => setImmediate(resolve))
			expect(seen).toEqual(['close'])
		} finally {
			await teardown()
		}
	})
})

it('a message handed to a socket that never connected is still read', async () => {
	const { state, clear } = await makeSession()
	state.creds.me = { id: '15550000001:1@s.whatsapp.net', lid: '9990001:1@lid', name: 'Test' }
	const sock = makeWASocket({ auth: state, logger: P({ level: 'silent' }), autoConnect: false })
	try {
		sock.signalRepository.decryptMessage = async () => encodeWAMessage({ conversation: 'hi' }) as Uint8Array
		const received = new Promise<string>(resolve =>
			sock.ev.on('messages.upsert', ({ messages }) => resolve(messages[0]!.key.id!))
		)
		sock.ws.emit('CB:message', textMessage('HANDED-OVER'))
		expect(await received).toBe('HANDED-OVER')
	} finally {
		await sock.end(undefined)
		await clear()
	}
})

describe('held sender lookup across reconnects', () => {
	it.each([
		['without a lookup on the new connection', {}],
		['with the same sender on the new connection', { sender_pn: '15550000002@s.whatsapp.net' }]
	])('does not block a replacement connection %s or send a stale nack on failure', async (_, newAttrs) => {
		const { sock, ws, answersTo, finishDecryption, teardown, seen, decrypted } = await setup({ autoConnect: false })
		let fail!: () => void
		const held = new Promise<never>((_, reject) => (fail = () => reject(new Error('read failed'))))
		const read = jest.spyOn(sock.signalRepository.lidMapping, 'getLIDForPN').mockReturnValueOnce(held)
		try {
			finishDecryption()
			ws.emit('CB:message', textMessage('OLD', { sender_pn: '15550000002@s.whatsapp.net' }))
			await until(() => read.mock.calls.length > 0)
			await sock.disconnect()
			sock.connect().catch(() => {})
			await until(() => ws.frames >= 2)
			await sleep(10)
			ws.emit('CB:message', textMessage('NEW', newAttrs))
			await until(() => decrypted.includes('NEW'))
			await sleep(20)
			sock.ev.flush()
			expect(seen).toEqual(['close', 'NEW'])
			expect(decrypted).toEqual(['NEW'])
			expect(answersTo('NEW')).toEqual(['receipt'])

			fail()
			await sleep(30)
			sock.ev.flush()
			expect(answersTo('OLD')).toEqual([])
			expect(answersTo('NEW')).toEqual(['receipt'])
		} finally {
			fail()
			await teardown()
		}
	})

	it.each([
		['getLIDForPN', 'the last connection'],
		['migrateSession', 'the last connection'],
		['saving the LID', 'the last connection'],
		['getLIDForPN', 'a connection before a logout'],
		['migrateSession', 'a connection before a logout'],
		['saving the LID', 'a connection before a logout']
	] as const)('keeps the newer LID of a sender when %s of %s ends late', async (name, from) => {
		const { sock, ws, answersTo, finishDecryption, teardown, decrypted } = await setup({ autoConnect: false })
		const pn = '15550000002@s.whatsapp.net'
		const { lidMapping } = sock.signalRepository
		let resume!: () => void
		const held = new Promise<void>(resolve => (resume = resolve))
		let isHeld = false
		const holdOnce = async () => {
			if (isHeld) return
			isHeld = true
			await held
		}

		if (name === 'getLIDForPN') {
			const lookUp = lidMapping.getLIDForPN.bind(lidMapping)
			lidMapping.getLIDForPN = async (...args) => {
				if (isHeld) return lookUp(...args)
				await holdOnce()
				return null
			}
		} else if (name === 'saving the LID') {
			const { keys } = sock.authState
			const read = keys.get.bind(keys)
			keys.get = async (type, ids) => {
				const rows = await read(type, ids)
				// only a save reads both directions
				if (type === 'lid-mapping' && ids.some(id => id.endsWith('_reverse')) && ids.length > 1) await holdOnce()
				return rows
			}
		} else {
			const { migrateSession } = sock.signalRepository
			sock.signalRepository.migrateSession = async (...args) => {
				await holdOnce()
				return migrateSession(...args)
			}
		}

		try {
			finishDecryption()
			ws.emit('CB:message', textMessage('OLD', { sender_pn: pn }))
			await until(() => isHeld)
			await sock.disconnect()
			sock.connect().catch(() => {})
			await until(() => ws.frames >= 2)
			await sleep(10)
			if (from === 'a connection before a logout') {
				await sock.logout()
				sock.connect().catch(() => {})
				await sleep(20)
			}

			ws.emit('CB:message', textMessage('NEW', { from: '9990003@lid', sender_pn: pn }))
			await until(() => decrypted.includes('NEW'))
			expect(await lidMapping.getLIDForPN(pn)).toBe('9990003@lid')

			resume()
			await sleep(50)
			expect(await lidMapping.getLIDForPN(pn)).toBe('9990003@lid')
			expect(decrypted).toEqual(['NEW'])
			expect(answersTo('OLD')).toEqual([])
		} finally {
			resume()
			await teardown()
		}
	})

	it('keeps the newer LID whichever store read of the old message ends late', async () => {
		const pn = '15550000002@s.whatsapp.net'
		const held: string[] = []
		for (let index = 0; ; index++) {
			const { sock, ws, finishDecryption, teardown, decrypted } = await setup({ autoConnect: false })
			const { keys } = sock.authState
			const read = keys.get.bind(keys)
			let resume!: () => void
			const paused = new Promise<void>(resolve => (resume = resolve))
			let reads = 0
			let isHeld = false
			keys.get = async (type, ids) => {
				const rows = await read(type, ids)
				if (reads++ === index) {
					isHeld = true
					held.push(type)
					await paused
				}

				return rows
			}

			try {
				finishDecryption()
				ws.emit('CB:message', textMessage('OLD', { sender_pn: pn }))
				await until(() => isHeld || decrypted.includes('OLD'))
				// the message no longer reads anything before its turn
				if (decrypted.includes('OLD')) break
				await sock.disconnect()
				sock.connect().catch(() => {})
				await until(() => ws.frames >= 2)
				ws.emit('CB:message', textMessage('NEW', { from: '9990003@lid', sender_pn: pn }))
				await sleep(20)
				resume()
				await until(() => decrypted.includes('NEW'))
				await sleep(20)
				expect(await sock.signalRepository.lidMapping.getLIDForPN(pn)).toBe('9990003@lid')
				expect(decrypted).toEqual(['NEW'])
			} finally {
				resume()
				await teardown()
			}
		}

		// the lookup, the move of the session and the save
		expect(new Set(held)).toEqual(new Set(['lid-mapping', 'device-list', 'session']))
		expect(held.filter(type => type === 'lid-mapping').length).toBeGreaterThan(1)
	}, 20_000)

	it('hands over a kept channel post before a post of the new connection', async () => {
		const { sock, ws, seen, finishDecryption, teardown } = await setup({ autoConnect: false })
		let resume!: () => void
		const held = new Promise<null>(resolve => (resume = () => resolve(null)))
		const read = jest.spyOn(sock.signalRepository.lidMapping, 'getLIDForPN').mockReturnValueOnce(held)
		const post = (id: string) =>
			ws.emit('CB:message', {
				tag: 'message',
				attrs: {
					id,
					offline: '0',
					from: '120363000000000001@newsletter',
					type: 'text',
					t: '1700000000',
					server_id: id
				},
				content: [
					{ tag: 'plaintext', attrs: {}, content: proto.Message.encode({ conversation: `text of ${id}` }).finish() }
				]
			})
		const texts: (string | null | undefined)[] = []
		sock.ev.on('messages.upsert', ({ messages }) => texts.push(...messages.map(m => m.message?.conversation)))
		try {
			finishDecryption()
			ws.emit('CB:message', textMessage('OLD', { offline: '0', sender_pn: '15550000002@s.whatsapp.net' }))
			await until(() => read.mock.calls.length > 0)
			post('100')
			await sock.disconnect()
			sock.connect().catch(() => {})
			await until(() => ws.frames >= 2)
			await sleep(10)
			post('101')
			await until(() => {
				sock.ev.flush()
				return seen.length >= 3
			})
			expect(seen).toEqual(['close', '100', '101'])
			expect(texts).toEqual(['text of 100', 'text of 101'])
		} finally {
			resume()
			await teardown()
		}
	})

	it('does not hold up the offline messages of the new connection', async () => {
		const { sock, ws, finishDecryption, teardown, decrypted } = await setup({ autoConnect: false })
		let resume!: () => void
		const held = new Promise<null>(resolve => (resume = () => resolve(null)))
		const read = jest.spyOn(sock.signalRepository.lidMapping, 'getLIDForPN').mockReturnValueOnce(held)
		try {
			finishDecryption()
			ws.emit('CB:message', textMessage('OLD', { offline: '0', sender_pn: '15550000002@s.whatsapp.net' }))
			await until(() => read.mock.calls.length > 0)
			await sock.disconnect()
			sock.connect().catch(() => {})
			await until(() => ws.frames >= 2)
			await sleep(10)
			ws.emit('CB:message', textMessage('NEW', { offline: '0' }))
			ws.emit('CB:message', textMessage('LIVE'))
			await until(() => decrypted.length === 2)
			resume()
			await sleep(50)
			expect(decrypted).toEqual(['NEW', 'LIVE'])
		} finally {
			resume()
			await teardown()
		}
	})
})
