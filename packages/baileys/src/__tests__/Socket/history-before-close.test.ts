import { jest } from '@jest/globals'
import { promises as fs, stat } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import P from 'pino'
import { deflateSync } from 'zlib'
import { proto } from '../../../WAProto/index.js'
import { AbstractSocketClient } from '../../Socket/Client/types'

/** a server that accepts every connection and answers nothing after the handshake */
class FakeSocketClient extends AbstractSocketClient {
	open = false
	frames = 0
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
	send(_: Uint8Array | string, cb?: (err?: Error) => void) {
		cb?.()
		if (++this.frames === 1) {
			queueMicrotask(() => this.emit('frame', proto.HandshakeMessage.encode({ serverHello: {} }).finish()))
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
const { sqliteDriverLoaders, useSqliteAuthState } = await import('../../Utils/use-sqlite-auth-state')
const { WorkInSteps } = await import('../../Utils/work-in-steps')

const hasNodeSqlite = await sqliteDriverLoaders['node:sqlite']().then(
	() => true,
	() => false
)

const MESSAGES = 1_200
const PAIRS = 20
const { HistorySyncType } = proto.HistorySync
const part = deflateSync(
	proto.HistorySync.encode({
		syncType: HistorySyncType.RECENT,
		conversations: Array.from({ length: PAIRS }, (_, chat) => ({
			id: `99900${chat}@lid`,
			pnJid: `1555000${chat}@s.whatsapp.net`,
			messages: Array.from({ length: MESSAGES / PAIRS }, (_, i) => ({
				message: {
					key: { remoteJid: `99900${chat}@lid`, id: `ID${chat}-${i}`, fromMe: false },
					messageTimestamp: 1_700_000_000,
					message: { conversation: 'hi', messageContextInfo: { messageSecret: Buffer.alloc(32, `${chat} ${i} `) } }
				}
			}))
		}))
	}).finish()
)
const { HISTORY_SYNC_NOTIFICATION } = proto.Message.ProtocolMessage.Type
const notification = {
	key: { id: 'PART', fromMe: true, remoteJid: '15550000001@s.whatsapp.net' },
	messageTimestamp: 1_700_000_000,
	message: {
		protocolMessage: {
			type: HISTORY_SYNC_NOTIFICATION,
			historySyncNotification: { syncType: HistorySyncType.RECENT as number, initialHistBootstrapInlinePayload: part }
		}
	}
}

const turn = () => new Promise(resolve => setImmediate(resolve))

/** Every look at the clock is 10 ms later, so each step of the work is long enough for a break */
const slowClock = () => {
	let now = 0
	return jest.spyOn(performance, 'now').mockImplementation(() => (now += 10))
}

/** Processes a part and drops the connection some turns of the event loop after it was decoded */
const run = async (turns: number) => {
	const dir = await fs.mkdtemp(join(tmpdir(), 'baileys-history-'))
	const open = () => useSqliteAuthState({ dbPath: join(dir, 'auth.db'), driver: 'node:sqlite' })
	const auth = await open()
	auth.state.creds.me = { id: '15550000001:1@s.whatsapp.net', lid: '9990001:1@lid', name: 'Test' }
	const sock = makeWASocket({
		auth: auth.state,
		logger: P({ level: 'silent' }),
		markOnlineOnConnect: false,
		fireInitQueries: false,
		shouldSyncHistoryMessage: () => true
	})
	const ws = sock.ws as unknown as FakeSocketClient
	const seen: string[] = []
	sock.ev.on('messaging-history.set', ({ messages }) => seen.push(`${messages.length} messages`))
	const closed = new Promise<void>(resolve =>
		sock.ev.on('connection.update', ({ connection }) => {
			if (connection !== 'close') return
			seen.push('close')
			// as an app does that opens its key store again for the next connection
			auth.close()
			resolve()
		})
	)

	const decode = proto.HistorySync.decode
	const spy = jest.spyOn(proto.HistorySync, 'decode').mockImplementation((...args) => {
		const drop = (left: number) => (left ? setImmediate(drop, left - 1) : ws.drop())
		if (turns) drop(turns)
		else queueMicrotask(() => ws.drop())
		return decode(...args)
	})
	const clock = slowClock()
	try {
		while (ws.frames < 2) await turn()
		await sock.upsertMessage(notification, 'append')
		await closed
		for (let i = 0; i < 10; i++) await turn()

		const { state, close } = await open()
		const ids = Array.from({ length: MESSAGES }, (_, i) => {
			const chat = `99900${i % PAIRS}`
			return `${chat}@lid_${chat}@lid_ID${i % PAIRS}-${Math.floor(i / PAIRS)}`
		})
		const secrets = Object.values(await state.keys.get('message-secret', ids)).filter(Boolean).length
		const pairs = Object.keys(
			await state.keys.get(
				'lid-mapping',
				Array.from({ length: PAIRS }, (_, chat) => `1555000${chat}`)
			)
		).length
		close()
		return { seen, secrets, pairs }
	} finally {
		spy.mockRestore()
		clock.mockRestore()
		await sock.end(undefined)
		await fs.rm(dir, { recursive: true, force: true })
	}
}

const describeSqlite = hasNodeSqlite ? describe : describe.skip

describeSqlite('a history sync part that is being processed when the connection ends', () => {
	it.each([0, 1, 2, 3, 4, 5, 6, 8, 10, 12])(
		'reaches the app and the key store before the close, dropped after %i turns',
		async turns => {
			expect(await run(turns)).toEqual({ seen: [`${MESSAGES} messages`, 'close'], secrets: MESSAGES, pairs: PAIRS })
		}
	)
})

describe('work in steps', () => {
	afterEach(() => {
		jest.useRealTimers()
	})

	it('has breaks again with the next connection', async () => {
		const steps = new WorkInSteps()
		const isBreak = async (startedAt = 0) => {
			const done = steps.begin(startedAt)
			let hadTurn = false
			setImmediate(() => (hadTurn = true))
			await steps.nextStep()
			done()
			return hadTurn
		}

		expect(await isBreak()).toBe(true)
		expect(await steps.finish(async () => {})).toBe(true)
		expect(await isBreak()).toBe(false)
		steps.resume()
		expect(await isBreak()).toBe(true)
		// short work has none
		expect(await isBreak(performance.now())).toBe(false)
	})

	it('lets a timer that is due run in a break after a socket read', async () => {
		const steps = new WorkInSteps()
		const hadTurn = await new Promise<boolean>((resolve, reject) => {
			// a file system call calls back in the same phase of the event loop as a socket
			stat(process.execPath, () => {
				let isDue = false
				setTimeout(() => (isDue = true), 1)
				const until = performance.now() + 10
				while (performance.now() < until);
				steps.begin(0)
				steps.nextStep().then(() => resolve(isDue), reject)
			})
		})
		expect(hadTurn).toBe(true)
	})

	it('does not hold up the end of the connection for longer than two seconds', async () => {
		jest.useFakeTimers()
		const steps = new WorkInSteps()
		steps.begin()
		const finished = steps.finish(async () => {})
		await jest.advanceTimersByTimeAsync(2_000)
		expect(await finished).toBe(false)
	})
})
