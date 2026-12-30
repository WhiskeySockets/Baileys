import { jest } from '@jest/globals'
import { readFileSync } from 'fs'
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
const { encodeWAMessage } = await import('../../Utils/generics')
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
})
