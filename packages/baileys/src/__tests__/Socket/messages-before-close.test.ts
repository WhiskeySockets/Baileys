import { Boom } from '@hapi/boom'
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
const { readTcTokenIndex } = await import('../../Utils/tc-token-utils')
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
	let savesWaitFor: Promise<void> | undefined
	for (const name of ['get', 'set'] as const) {
		const call = state.keys[name] as (...args: unknown[]) => unknown
		state.keys[name] = (async (...args: unknown[]) => {
			storeCalls.push(name)
			if (name === 'set') await savesWaitFor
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
		/** saves that start from now on wait for this */
		holdSaves: (until: Promise<void>) => {
			savesWaitFor = until
		},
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

	it('reaches the app when its keys take longer than that to save', async () => {
		const { sock, ws, seen, holdSaves, teardown } = await setup()
		let saves = 0
		sock.signalRepository.decryptMessage = async () => {
			for (; saves < 6; saves++) {
				holdSaves(sleep(550).then(() => {}))
				await sock.authState.keys.set({ session: { a: Buffer.from([saves]) } })
			}

			return encodeWAMessage({ conversation: 'secret text' }) as Uint8Array
		}

		try {
			ws.emit('CB:message', textMessage('SAVES'))
			await until(() => saves > 0)
			await sock.end(undefined)
			expect(seen).toEqual(['SAVES', 'close'])
		} finally {
			await teardown()
		}
	})

	it.each([
		['its keys', 'decryptMessage'],
		['the group key that comes with it', 'processSenderKeyDistributionMessage']
	] as const)('is left to the server when the socket can not save %s any more', async (_, method) => {
		const { sock, ws, seen, answersTo, teardown } = await setup()
		let hasTried = false
		sock.signalRepository.decryptMessage = async () =>
			encodeWAMessage({
				conversation: 'hi',
				senderKeyDistributionMessage: { groupId: '1@g.us', axolotlSenderKeyDistributionMessage: Buffer.alloc(1) }
			}) as Uint8Array
		sock.signalRepository[method] = async () => {
			hasTried = true
			throw new Boom('Connection Closed', { statusCode: DisconnectReason.connectionClosed })
		}

		try {
			ws.emit('CB:message', textMessage('REFUSED'))
			await until(() => hasTried)
			await sleep(100)
			expect(seen).toEqual([])
			expect(answersTo('REFUSED')).toEqual([])
		} finally {
			await teardown()
		}
	})

	it('is not reported to the app after the close if it could not be read', async () => {
		const { sock, ws, seen, teardown } = await setup()
		let fail!: () => void
		sock.signalRepository.decryptMessage = async () => {
			await new Promise<void>(resolve => (fail = resolve))
			throw new Error('Connection Closed')
		}

		try {
			ws.emit('CB:message', textMessage('UNREAD'))
			await until(() => !!fail)
			await sock.end(undefined)
			fail()
			await sleep(300)
			expect(seen).toEqual(['close'])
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
			await until(() => {
				sock.ev.flush()
				return seen.length >= 2
			})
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

describe('keys that are being saved when the socket ends', () => {
	const ends: [string, Partial<UserFacingSocketConfig>, (sock: Setup['sock']) => Promise<void>][] = [
		['end()', {}, sock => sock.end(undefined)],
		['destroy()', { autoConnect: false }, sock => sock.destroy()]
	]

	it.each(ends)('are saved before it is over: %s', async (_, config, end) => {
		const { sock, holdSaves, teardown } = await setup(config)
		let release!: () => void
		holdSaves(new Promise(resolve => (release = resolve)))
		try {
			let isSaved = false
			const saving = Promise.resolve(sock.authState.keys.set({ 'device-list': { a: ['0'] } })).then(
				() => (isSaved = true)
			)
			const ending = end(sock)
			await sleep(50)
			expect(isSaved).toBe(false)
			release()
			await ending
			expect(isSaved).toBe(true)
			await saving
		} finally {
			release()
			await teardown()
		}
	})

	it.each(ends)(
		'do not hold it up for long, and a change that comes too late is refused: %s',
		async (_, config, end) => {
			const { sock, seen, holdSaves, storeCalls, teardown } = await setup(config)
			let release!: () => void
			holdSaves(new Promise(resolve => (release = resolve)))
			const { keys } = sock.authState
			const saving = keys.set({ 'device-list': { a: ['0'] } })
			let goOn!: () => void
			const isTold = new Promise<void>(resolve => (goOn = resolve))
			const late = keys
				.transaction(async () => {
					await isTold
					await keys.set({ 'device-list': { b: ['0'] } })
				}, 'late')
				.catch((error: Error) => error.message)
			try {
				const start = Date.now()
				await end(sock)
				expect(Date.now() - start).toBeGreaterThan(1_900)
				expect(Date.now() - start).toBeLessThan(3_000)
				expect(seen).toEqual(['close'])
				const { length } = storeCalls
				goOn()
				expect(await late).toBe('Connection Closed')
				expect(storeCalls).toHaveLength(length)
			} finally {
				release()
				await saving
				await teardown()
			}
		}
	)

	it('are saved if the app only changes them when it hears of the close', async () => {
		const { sock, closed, teardown } = await setup()
		const { keys } = sock.authState
		let saving: Promise<void> | undefined
		sock.ev.on('connection.update', ({ connection }) => {
			if (connection === 'close') saving = Promise.resolve(keys.set({ 'device-list': { a: ['0'] } }))
		})
		try {
			await sock.end(undefined)
			await closed()
			await saving
			expect(await keys.get('device-list', ['a'])).toEqual({ a: ['0'] })
		} finally {
			await teardown()
		}
	})

	it('are saved at the next try if the first one fails, also after the close', async () => {
		const { sock, holdSaves, teardown } = await setup()
		const { creds, keys } = sock.authState
		const keyId = String(creds.nextPreKeyId)
		let next: ReturnType<typeof makeWASocket> | undefined
		try {
			const busy = Promise.reject(new Error('busy'))
			busy.catch(() => {})
			holdSaves(busy)
			const sending = sock.sendRetryRequest(textMessage('ASKS'), true).catch(() => {})
			await until(() => String(creds.nextPreKeyId) !== keyId)
			await sleep(5)
			holdSaves(Promise.resolve())
			await sock.end(undefined)
			next = makeWASocket({ auth: { creds, keys }, logger: P({ level: 'silent' }), fireInitQueries: false })
			const { ws } = next as unknown as Setup
			await until(() => ws.frames >= 2)
			ws.emit('CB:success', { tag: 'success', attrs: { t: '1700000000', lid: '9990001:1@lid' } })
			expect(Object.keys(await next.authState.keys.get('pre-key', [keyId]))).toEqual([keyId])
			await sending
		} finally {
			await next?.end(undefined)
			await teardown()
		}
	})

	it('include the list of tokens that is usually saved a few seconds later', async () => {
		const { sock, ws, answersTo, teardown } = await setup()
		try {
			const token = { tag: 'token', attrs: { type: 'trusted_contact', t: '1700000000' }, content: Buffer.from('token') }
			ws.emit('CB:notification', {
				tag: 'notification',
				attrs: { id: 'TOKEN', from: '9990002@lid', type: 'privacy_token' },
				content: [{ tag: 'tokens', attrs: {}, content: [token] }]
			})
			await until(() => answersTo('TOKEN').length > 0)
			await sock.end(undefined)
			expect(await readTcTokenIndex(sock.authState.keys)).toEqual(['9990002@lid'])
		} finally {
			await teardown()
		}
	})

	it('do not hold back the close of a socket that can connect again', async () => {
		const { sock, seen, holdSaves, teardown } = await setup({ autoConnect: false })
		let release!: () => void
		holdSaves(new Promise(resolve => (release = resolve)))
		const saving = sock.authState.keys.set({ 'device-list': { a: ['0'] } })
		try {
			const start = Date.now()
			await sock.disconnect()
			expect(Date.now() - start).toBeLessThan(1_000)
			expect(seen).toEqual(['close'])
		} finally {
			release()
			await saving
			await teardown()
		}
	})
})

describe('a socket whose login another one takes over', () => {
	const login = (ws: Setup['ws']) =>
		ws.emit('CB:success', { tag: 'success', attrs: { t: '1700000000', lid: '9990001:1@lid' } })
	const replace = (state: Setup['sock']['authState']) => {
		const sock = makeWASocket({
			auth: { ...state },
			logger: P({ level: 'silent' }),
			markOnlineOnConnect: false,
			fireInitQueries: false
		})
		return { sock, ws: sock.ws as unknown as FakeSocketClient }
	}

	/** The connection goes on until this is called: it still gets messages, and the server takes its answers */
	const holdClose = (ws: FakeSocketClient) => {
		let finish!: () => void
		const isOver = new Promise<void>(resolve => (finish = resolve))
		ws.close = async () => {
			await isOver
			ws.open = false
		}

		return finish
	}

	/** Reads each message once, as that uses up its key. `BEGUN` waits, and `UNREADABLE` fails */
	const readOnce = (
		{ authState, signalRepository }: Setup['sock'],
		used: Set<string>,
		begunWaitsFor?: Promise<void>
	) => {
		signalRepository.decryptMessage = async ({ ciphertext }) => {
			const id = Buffer.from(ciphertext).toString()
			if (id === 'UNREADABLE') throw new Error('Bad MAC')
			if (id === 'BEGUN') await begunWaitsFor
			return authState.keys.transaction(async () => {
				if (used.has(id)) throw new Error('Key used already or never filled')
				used.add(id)
				await authState.keys.set({ session: { [id]: Buffer.from([1]) } })
				return encodeWAMessage({ conversation: `text of ${id}` }) as Uint8Array
			}, id)
		}
	}

	const textsOf = ({ ev }: Setup['sock']) => {
		const texts: string[] = []
		ev.on('messages.upsert', ({ messages }) => {
			texts.push(...messages.map(({ message }) => message?.conversation ?? 'unread'))
		})
		return texts
	}

	const answers = (ws: FakeSocketClient, id: string) =>
		ws.sent
			.filter(({ tag, attrs }) => tag !== 'iq' && attrs.id === id)
			.map(({ tag, attrs }) => (attrs.type === 'retry' ? 'retry' : attrs.error ? `error ${attrs.error}` : tag))

	it('gives a message to the app when its receipt was being sent as the login changed hands', async () => {
		const { sock, ws, seen, closed, teardown } = await setup({ autoConnect: false })
		login(ws)
		const next = replace(sock.authState)
		try {
			await until(() => next.ws.frames >= 2)
			await sleep(20)
			const send = ws.send.bind(ws)
			let finish: (() => void) | undefined
			ws.send = (data, cb) => {
				send(data)
				void decodeBinaryNode(Buffer.from(data as Uint8Array)).then(({ tag, attrs }) => {
					if (tag === 'receipt' && attrs.id === 'RECEIVED') finish = () => cb?.()
					else cb?.()
				})
				return true
			}

			readOnce(sock, new Set())
			ws.emit('CB:message', textMessage('RECEIVED'))
			await until(() => !!finish)
			expect(answers(ws, 'RECEIVED')).toEqual(['receipt'])
			login(next.ws)
			// it stops waiting for the message, which goes on
			await closed()
			finish!()
			await sleep(60)
			sock.ev.flush()
			expect(seen.filter(id => id === 'RECEIVED')).toHaveLength(1)
		} finally {
			await next.sock.end(undefined)
			await teardown()
		}
	}, 8_000)

	it('closes at once, and answers no message that it can not read any more', async () => {
		const { sock, ws, seen, startMessage, teardown } = await setup()
		const errors: unknown[] = []
		sock.ev.on('connection.update', ({ lastDisconnect }) => {
			if (lastDisconnect) errors.push((lastDisconnect.error as { output?: { statusCode: number } }).output?.statusCode)
		})
		login(ws)
		const next = replace(sock.authState)
		try {
			await until(() => next.ws.frames >= 2)
			// the next one is only connected so far
			expect(ws.isOpen).toBe(true)
			await startMessage(textMessage('BEFORE'))
			ws.sent = []
			login(next.ws)
			ws.emit('CB:message', textMessage('AFTER'))
			await until(() => seen.includes('close'))
			expect(errors).toEqual([440])
			expect(ws.sent.filter(({ tag }) => tag !== 'iq')).toEqual([])
		} finally {
			await next.sock.end(undefined)
			await teardown()
		}
	})

	it('finishes the message that it has begun, and saves its keys', async () => {
		const { sock, ws, seen, teardown } = await setup()
		let goOn: (() => void) | undefined
		sock.signalRepository.decryptMessage = async () => {
			await new Promise<void>(resolve => (goOn = resolve))
			// such as the group key that comes with it
			await sock.authState.keys.set({ session: { a: Buffer.from([1]) } })
			return encodeWAMessage({ conversation: 'secret text' }) as Uint8Array
		}

		login(ws)
		const next = replace(sock.authState)
		try {
			await until(() => next.ws.frames >= 2)
			ws.emit('CB:message', textMessage('BEGUN'))
			await until(() => !!goOn)
			login(next.ws)
			await sleep(20)
			goOn!()
			await until(() => seen.includes('close'))
			expect(seen).toContain('BEGUN')
			expect((await next.sock.authState.keys.get('session', ['a'])).a).toEqual(Buffer.from([1]))
		} finally {
			await next.sock.end(undefined)
			await teardown()
		}
	})

	it('answers no message that it begins to read only then, as the next one gets it', async () => {
		const { sock, ws, teardown } = await setup()
		const texts = textsOf(sock)
		const used = new Set<string>()
		let goOn!: () => void
		readOnce(sock, used, new Promise(resolve => (goOn = resolve)))
		login(ws)
		const next = replace(sock.authState)
		const last = replace(sock.authState)
		readOnce(last.sock, used)
		const lastTexts = textsOf(last.sock)
		const finishClose = holdClose(ws)
		try {
			await until(() => next.ws.frames >= 2 && last.ws.frames >= 2)
			ws.emit('CB:message', textMessage('BEGUN'))
			await sleep(5)
			login(next.ws)
			ws.emit('CB:message', textMessage('LATE', { from: '9990003@lid' }))
			ws.emit('CB:message', textMessage('UNREADABLE', { from: '9990004@lid' }))
			// this one has nothing to read
			ws.emit('CB:message', {
				tag: 'message',
				attrs: { id: 'CHANNEL', from: '1234@newsletter', type: 'text', t: '1700000000' },
				content: [
					{ tag: 'plaintext', attrs: {}, content: proto.Message.encode({ conversation: 'text of CHANNEL' }).finish() }
				]
			})
			await until(() => used.has('LATE') && answers(ws, 'CHANNEL').length > 0)
			await sleep(20)
			expect([answers(ws, 'LATE'), answers(ws, 'UNREADABLE'), answers(ws, 'CHANNEL')]).toEqual([[], [], ['ack']])

			// the next one is replaced before it gets them
			login(last.ws)
			goOn()
			await until(() => answers(ws, 'BEGUN').length > 0)
			last.ws.emit('CB:message', textMessage('LATE', { from: '9990003@lid' }))
			last.ws.emit('CB:message', textMessage('UNREADABLE', { from: '9990004@lid' }))
			await until(() => answers(last.ws, 'LATE').length > 0 && answers(last.ws, 'UNREADABLE').length > 0)
			last.sock.ev.flush()
			await sleep(20)
			expect([answers(ws, 'BEGUN'), texts]).toEqual([['receipt'], ['text of CHANNEL', 'text of BEGUN']])
			expect([answers(last.ws, 'LATE'), answers(last.ws, 'UNREADABLE')]).toEqual([['receipt'], ['retry']])
			expect(lastTexts).toContain('text of LATE')
		} finally {
			finishClose()
			await next.sock.end(undefined)
			await last.sock.end(undefined)
			await teardown()
		}
	})

	it('leaves the answer to the next one for a message that it still gives to the app', async () => {
		const { sock, ws, closed, teardown } = await setup()
		const texts = textsOf(sock)
		const used = new Set<string>()
		let goOn!: () => void
		readOnce(sock, used, new Promise(resolve => (goOn = resolve)))
		login(ws)
		const next = replace(sock.authState)
		readOnce(next.sock, used)
		const nextTexts = textsOf(next.sock)
		try {
			await until(() => next.ws.frames >= 2)
			ws.emit('CB:message', textMessage('BEGUN'))
			await sleep(5)
			login(next.ws)
			// it had no answer
			next.ws.emit('CB:message', textMessage('BEGUN'))
			await sleep(5)
			goOn()
			await closed()
			await until(() => answers(next.ws, 'BEGUN').length > 0)
			next.sock.ev.flush()
			await sleep(20)
			expect([answers(ws, 'BEGUN'), answers(next.ws, 'BEGUN')]).toEqual([[], ['receipt']])
			expect([texts, nextTexts]).toEqual([['text of BEGUN'], []])
		} finally {
			await next.sock.end(undefined)
			await teardown()
		}
	})

	it('sends no other answer if it can not ask for a message again any more', async () => {
		let goOn: (() => void) | undefined
		const { sock, ws, teardown } = await setup({
			msgRetryCounterCache: {
				get: async <T>() => {
					await new Promise<void>(resolve => (goOn = resolve))
					// it was asked for once, so this request needs a new key, which is saved first
					return 1 as T
				},
				set: async () => {},
				del: async () => {},
				flushAll: async () => {}
			}
		})
		readOnce(sock, new Set())
		login(ws)
		const next = replace(sock.authState)
		readOnce(next.sock, new Set())
		const finishClose = holdClose(ws)
		try {
			await until(() => next.ws.frames >= 2)
			ws.emit('CB:message', textMessage('UNREADABLE'))
			await until(() => !!goOn)
			login(next.ws)
			goOn!()
			await sleep(50)
			expect(answers(ws, 'UNREADABLE')).toEqual([])
			next.ws.emit('CB:message', textMessage('UNREADABLE'))
			await until(() => answers(next.ws, 'UNREADABLE').length > 0)
			expect(answers(next.ws, 'UNREADABLE')).toEqual(['retry'])
		} finally {
			finishClose()
			await next.sock.end(undefined)
			await teardown()
		}
	})

	it('gives a chat history to the app that it has begun to read, and the next one does not wait for its download', async () => {
		const { sock, ws, seen, teardown } = await setup()
		const download = jest.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise(() => {}))
		let goOn: (() => void) | undefined
		sock.signalRepository.decryptMessage = async () => {
			await new Promise<void>(resolve => (goOn = resolve))
			return encodeWAMessage({
				protocolMessage: {
					type: proto.Message.ProtocolMessage.Type.HISTORY_SYNC_NOTIFICATION,
					historySyncNotification: {
						syncType: proto.HistorySync.HistorySyncType.RECENT,
						directPath: '/history',
						mediaKey: Buffer.alloc(32, 1)
					}
				}
			}) as Uint8Array
		}

		login(ws)
		const next = replace(sock.authState)
		try {
			await until(() => next.ws.frames >= 2)
			ws.emit('CB:message', textMessage('HISTORY', { from: '9990001@lid', recipient: '9990001@lid' }))
			await until(() => !!goOn)
			login(next.ws)
			await sleep(20)
			const start = Date.now()
			goOn!()
			await next.sock.authState.keys.get('session', ['a'])
			expect(Date.now() - start).toBeLessThan(1_000)
			await until(() => seen.includes('close'))
			expect(seen).toContain('HISTORY')
			expect(download).toHaveBeenCalledTimes(1)
		} finally {
			download.mockRestore()
			await next.sock.end(undefined)
			await teardown()
		}
	})

	it.each([
		['a message', 'decryptMessage', true, {}, 'msg'],
		['a group message', 'decryptGroupMessage', false, { from: '1234@g.us', participant: '9990002@lid' }, 'skmsg']
	] as const)(
		'leaves %s to it whose keys take too long to save, and then gives it to nobody',
		async (_, method, autoConnect, attrs, type) => {
			const { sock, ws, seen, closed, teardown } = await setup({ autoConnect })
			const node = textMessage('SLOW', attrs)
			;(node.content as BinaryNode[])[0]!.attrs.type = type
			const text = encodeWAMessage({ conversation: 'secret text' }) as Uint8Array
			let save!: () => void
			let isRead = false
			sock.signalRepository[method] = async () => {
				await new Promise<void>(resolve => (save = resolve))
				isRead = true
				return text
			}

			login(ws)
			const next = replace(sock.authState)
			next.sock.signalRepository[method] = async () => {
				await until(() => isRead)
				throw new Error('Key used already or never filled')
			}

			const received: string[] = []
			next.sock.ev.on('messages.upsert', ({ messages }) =>
				received.push(...messages.map(({ key, message }) => `${key.id} ${message?.conversation}`))
			)
			try {
				await until(() => next.ws.frames >= 2)
				ws.emit('CB:message', node)
				await until(() => !!save)
				login(next.ws)
				next.ws.emit('CB:message', { ...node })
				await closed()
				save()
				await until(() => next.ws.sent.some(({ attrs }) => attrs.id === 'SLOW'))
				next.sock.ev.flush()
				await sleep(20)
				expect(seen).toEqual(['close'])
				expect(received).toEqual(['SLOW secret text'])
				expect(next.ws.sent.filter(({ attrs }) => attrs.id === 'SLOW').map(({ tag }) => tag)).toEqual(['receipt'])
			} finally {
				await next.sock.end(undefined)
				await teardown()
			}
		}
	)

	it.each(['for the first time', 'again'])('is not closed by it while it connects %s', async when => {
		const { sock, ws, seen, teardown } = await setup({ autoConnect: false })
		if (when === 'again') {
			login(ws)
			await sock.disconnect()
			sock.connect().catch(() => {})
			await until(() => ws.frames >= 2)
			seen.length = 0
		}

		// it has the keys, but no login yet
		await sock.authState.keys.set({ 'device-list': { a: ['0'] } })
		const next = replace(sock.authState)
		try {
			await until(() => next.ws.frames >= 2)
			login(next.ws)
			await sleep(50)
			expect(ws.isOpen).toBe(true)
			expect(seen).toEqual([])
		} finally {
			await next.sock.end(undefined)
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
