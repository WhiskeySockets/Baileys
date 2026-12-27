/** A socket whose account another socket or process has opened. */
import { jest } from '@jest/globals'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { ConnectionState } from '../../Types'

/** Connects to nothing. */
class FakeSocketClient extends AbstractSocketClient {
	isClosed = false
	isOpen = false
	isClosing = false
	isConnecting = true
	connect() {}
	async close() {
		this.isClosed = true
	}
	send() {
		return true
	}
}

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { default: makeWASocket } = await import('../../Socket')
const { DisconnectReason } = await import('../../Types')
const { makeCacheableSignalKeyStore } = await import('../../Utils')
const { openInMemory, pair } = await import('../TestUtils/signal-side')
const { DATABASES, silent } = await import('../TestUtils/auth-database')

const [, makeDatabase] = DATABASES[0]!

const connect = (auth: Parameters<typeof makeWASocket>[0]['auth']) => {
	const sock = makeWASocket({ auth, logger: silent })
	const closed = new Promise<ConnectionState['lastDisconnect']>(resolve =>
		sock.ev.on('connection.update', ({ connection, lastDisconnect }) => {
			if (connection === 'close') resolve(lastDisconnect)
		})
	)
	return { sock, closed }
}

const withStore = async (
	work: (store: Awaited<ReturnType<Awaited<ReturnType<typeof makeDatabase>>['openStore']>>) => Promise<void>
) => {
	const database = await makeDatabase()
	const store = await database.openStore()
	const { state, saveCreds, close } = await store.account('alice')
	pair(state.creds, '111:5@s.whatsapp.net', '9111:5@lid')
	await saveCreds()
	await close()
	try {
		await work(store)
	} finally {
		await store.close()
		await database.drop()
	}
}

const REPLACED = { error: { output: { statusCode: DisconnectReason.connectionReplaced } } }

it.each(['as it is', 'in a cache'])('closes as replaced when it saves something, with the store %s', cache =>
	withStore(async store => {
		const { state, saveCreds } = await store.account('alice')
		const keys = cache === 'in a cache' ? makeCacheableSignalKeyStore(state.keys, silent) : state.keys
		const { sock, closed } = connect({ creds: state.creds, keys })
		sock.ev.on('creds.update', saveCreds)
		const second = await store.account('alice')
		const other = connect(second.state)
		expect(await closed).toMatchObject(REPLACED)
		// an app that saves the credentials once more gets no error that it doesn't expect
		await expect(saveCreds()).resolves.toBeUndefined()
		expect(other.sock.ws.isClosed).toBe(false)
		await other.sock.end(undefined)
	})
)

it.each(['the same state', 'the state of the first'])('closes the first of two sockets with %s', from =>
	withStore(async store => {
		const { state } = await store.account('alice')
		const first = connect(state)
		const second = connect(from === 'the same state' ? state : first.sock.authState)
		expect(await first.closed).toMatchObject(REPLACED)
		await expect(first.sock.authState.keys.set({ 'device-list': { '1': ['0'] } })).rejects.toMatchObject(REPLACED.error)
		await second.sock.authState.keys.set({ 'device-list': { '1': ['0'] } })
		expect(second.sock.ws.isClosed).toBe(false)
		await second.sock.end(undefined)
	})
)

it('runs listeners outside its transactions, and with other stores inside as before', () =>
	withStore(async store => {
		const { state } = await store.account('alice')
		for (const [auth, isInside] of [
			[state, false],
			[{ creds: state.creds, keys: openInMemory().store }, true]
		] as const) {
			const { sock } = connect(auth)
			const { keys } = sock.authState
			const seen: boolean[] = []
			sock.ev.on('creds.update', () => {
				seen.push(keys.isInTransaction())
				void keys.set({ 'device-list': { '1': ['0'] } })
			})
			const failing = keys.transaction(async () => {
				sock.ev.emit('creds.update', {})
				throw new Error('abort')
			}, 'app')
			await expect(failing).rejects.toThrow('abort')
			expect(seen).toEqual([isInside])
			// a part of the transaction that failed, or not
			expect(await keys.get('device-list', ['1'])).toEqual(isInside ? {} : { '1': ['0'] })
			await sock.end(undefined)
		}
	}))

it('closes at once with a state that was closed', () =>
	withStore(async store => {
		const { state, close } = await store.account('alice')
		await close()
		expect(await connect(state).closed).toMatchObject({ error: { message: 'This auth state is closed' } })
	}))

const postgres = DATABASES.find(([name]) => name === 'Postgres')
if (postgres) {
	it('keeps the socket after losing a Postgres commit reply and retrying the same keys', async () => {
		const database = await postgres[1]()
		let loseReply = false
		const store = await database.openWithHook(async (sql, when) => {
			if (loseReply && sql === 'COMMIT' && when === 'after') {
				loseReply = false
				await database.query(
					'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()'
				)
				throw new Error('Lost the commit reply')
			}
		})
		try {
			const { state, saveCreds } = await store.account('alice')
			pair(state.creds, '111:5@s.whatsapp.net', '9111:5@lid')
			await saveCreds()
			const sock = makeWASocket({
				auth: state,
				logger: silent,
				transactionOpts: { maxCommitRetries: 2, delayBetweenTriesMs: 5 }
			})
			try {
				const { keys } = sock.authState
				loseReply = true
				await keys.transaction(async () => keys.set({ 'device-list': { '1': ['0'] } }), 'devices')
				expect(loseReply).toBe(false)
				await keys.set({ 'device-list': { '2': ['0'] } })
				expect(await keys.get('device-list', ['1', '2'])).toEqual({ '1': ['0'], '2': ['0'] })
				expect(sock.ws.isClosed).toBe(false)
				await saveCreds()
			} finally {
				await sock.end(undefined)
			}
		} finally {
			await store.close()
			await database.drop()
		}
	})
}
