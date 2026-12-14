import { Boom } from '@hapi/boom'
import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { Agent } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import P, { type Logger } from 'pino'
import makeWASocket, {
	type BaileysEventMap,
	DisconnectReason,
	jidNormalizedUser,
	makeCacheableSignalKeyStore,
	proto,
	useMultiFileAuthState
} from '../../../index'
import { postQrToMockPhone } from './mock-phone'

const DEFAULT_SOCKET_URL = 'wss://127.0.0.1:8080/ws/chat'
const DEFAULT_ADV_SECRET_KEY = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='
const DEFAULT_TIMEOUT_MS = 30_000
/**
 * Public root key of the Bartender mock server's Noise certificate chain.
 * Bartender derives its root from SHA-256("mock_root_key") (barback-core fixtures/keys.rs).
 */
const DEFAULT_NOISE_ROOT_PUBLIC_KEY = '705e3c5b8de052e7b646ffd569fe6f7984d3f24b45ed4b3a21ff715d303ecf73'

export type Socket = ReturnType<typeof makeWASocket>
export type WAMessageInfo = proto.IWebMessageInfo
export type MessagePredicate = (msg: WAMessageInfo) => boolean

export interface TestClientOptions {
	socketUrl?: string
	/** Defaults to a unique tmp dir so concurrent clients don't collide. */
	authDir?: string
	/** Force-wipe `authDir` before connecting. Defaults to true only when `authDir` was auto-generated. */
	resetAuthDir?: boolean
	/** Bartender derives a deterministic phone number from this. Defaults to a unique value. */
	pushName?: string
	advSecretKey?: string
	logLevel?: P.Level
	resolveTestGroup?: boolean
	testGroupName?: string
}

interface ResolvedConfig {
	socketUrl: string
	authDir: string
	pushName?: string
	advSecretKey: string
	logger: Logger
	agent: Agent
}

const uniquePushName = (prefix = 'baileys-e2e') => `${prefix}-${randomUUID()}`

const resolveConfig = (opts: TestClientOptions): ResolvedConfig => ({
	socketUrl: opts.socketUrl ?? process.env.SOCKET_URL ?? DEFAULT_SOCKET_URL,
	authDir: opts.authDir ?? join(tmpdir(), `baileys-e2e-${randomUUID()}`),
	pushName: opts.pushName,
	advSecretKey: opts.advSecretKey ?? process.env.ADV_SECRET_KEY ?? DEFAULT_ADV_SECRET_KEY,
	logger: P({ level: opts.logLevel ?? 'debug' }),
	// self-signed mock-server cert
	agent: new Agent({ rejectUnauthorized: false })
})

const getDisconnectReason = (lastDisconnect: { error?: unknown } | undefined): DisconnectReason | undefined => {
	const error = lastDisconnect?.error
	if (error instanceof Boom) {
		return error.output?.statusCode
	}

	return undefined
}

const describeDisconnect = (lastDisconnect: BaileysEventMap['connection.update']['lastDisconnect']): string => {
	const reason = getDisconnectReason(lastDisconnect)
	if (reason !== undefined) {
		return DisconnectReason[reason] ?? String(reason)
	}

	return lastDisconnect?.error?.message ?? 'unknown'
}

type AttemptResult =
	| { kind: 'open'; meJid: string; meLid: string | undefined }
	| { kind: 'reconnect'; reason: string }
	| { kind: 'logged-out' }
	| { kind: 'error'; error: Error }

interface AttemptOutcome {
	sock: Socket
	saveCreds: () => Promise<void>
	result: AttemptResult
	initialSyncWait: InitialSyncWait
}

interface InitialSyncWait {
	/** resolves once every history chunk of the login sync has been decrypted and processed */
	promise: Promise<void>
	cleanup: () => void
}

/**
 * The history chunks bartender sends at login, each on a fresh primary pkmsg session.
 * This list is the login sequence the mock implements, so it lives in exactly one place.
 */
export const LOGIN_SYNC_TYPES = [
	proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP,
	proto.HistorySync.HistorySyncType.RECENT,
	proto.HistorySync.HistorySyncType.PUSH_NAME,
	proto.HistorySync.HistorySyncType.NON_BLOCKING_DATA
] as const satisfies readonly proto.HistorySync.HistorySyncType[]

type LoginSyncType = (typeof LOGIN_SYNC_TYPES)[number]

const isLoginSyncType = (syncType: proto.HistorySync.HistorySyncType): syncType is LoginSyncType =>
	(LOGIN_SYNC_TYPES as readonly proto.HistorySync.HistorySyncType[]).includes(syncType)

/**
 * Waits for the login sync by events only, with no timer of its own. `messaging-history.set`
 * fires after a chunk is decrypted, and the mock phone replaces the primary Signal session
 * with each chunk, so the wait ends when no login type is pending. Any close rejects at once.
 * The harness socket uses the default `autoConnect`, so a close destroys it and no further
 * chunk can arrive on this emitter. The pairing restart (515) lands before `open`, and the
 * caller retries that case with a fresh socket, so rejecting here cannot swallow it.
 */
export const trackInitialSync = (sock: Pick<Socket, 'ev'>): InitialSyncWait => {
	const pendingSyncTypes = new Set<LoginSyncType>(LOGIN_SYNC_TYPES)
	let settled = false
	let resolveWait: () => void = () => {}

	let rejectWait: (error: Error) => void = () => {}

	const promise = new Promise<void>((resolve, reject) => {
		resolveWait = resolve
		rejectWait = reject
	})

	// A discarded attempt (pairing handoff, logout before open) can settle this promise
	// with no waiter left. Marking the rejection handled keeps that from surfacing as an
	// unhandled rejection, while anyone awaiting `promise` still sees it.
	void promise.catch(() => {})

	const onHistorySet = ({ syncType }: BaileysEventMap['messaging-history.set']) => {
		if (syncType === null || syncType === undefined || !isLoginSyncType(syncType)) {
			return
		}

		pendingSyncTypes.delete(syncType)
		if (pendingSyncTypes.size === 0) {
			settle(() => resolveWait())
		}
	}

	const onConnectionUpdate = ({ connection, lastDisconnect }: BaileysEventMap['connection.update']) => {
		if (connection === 'close') {
			settle(() =>
				rejectWait(
					new Error(`Connection closed before the initial sync completed (${describeDisconnect(lastDisconnect)})`)
				)
			)
		}
	}

	const cleanup = () => {
		sock.ev.off('messaging-history.set', onHistorySet)
		sock.ev.off('connection.update', onConnectionUpdate)
	}

	const settle = (action: () => void) => {
		if (settled) {
			return
		}

		settled = true
		cleanup()
		action()
	}

	sock.ev.on('messaging-history.set', onHistorySet)
	sock.ev.on('connection.update', onConnectionUpdate)

	return { promise, cleanup }
}

const attemptConnect = async (config: ResolvedConfig): Promise<AttemptOutcome> => {
	const { state, saveCreds } = await useMultiFileAuthState(config.authDir)
	state.creds.advSecretKey = config.advSecretKey

	const sock = makeWASocket({
		auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, config.logger) },
		waWebSocketUrl: config.socketUrl,
		noiseCertificateRoot: {
			publicKey: Buffer.from(process.env.NOISE_ROOT_PUBLIC_KEY ?? DEFAULT_NOISE_ROOT_PUBLIC_KEY, 'hex')
		},
		pushName: config.pushName,
		logger: config.logger,
		agent: config.agent,
		fetchAgent: config.agent
	})
	sock.ev.on('creds.update', saveCreds)

	// Registered before connecting so the buffered login chunks are not missed while
	// the socket sits in AwaitingInitialSync.
	const initialSyncWait = trackInitialSync(sock)

	const result = await new Promise<AttemptResult>(resolve => {
		let qrScanned = false

		sock.ev.on('connection.update', update => {
			const { connection, lastDisconnect, qr } = update

			if (qr && !qrScanned) {
				qrScanned = true
				postQrToMockPhone(config.socketUrl, qr).catch(error => resolve({ kind: 'error', error: toError(error) }))
				return
			}

			if (connection === 'open') {
				if (!sock.user?.id) {
					resolve({ kind: 'error', error: new Error('socket reported open without user.id') })
					return
				}

				resolve({ kind: 'open', meJid: jidNormalizedUser(sock.user.id), meLid: sock.user.lid })
				return
			}

			if (connection === 'close') {
				if (getDisconnectReason(lastDisconnect) === DisconnectReason.loggedOut) {
					resolve({ kind: 'logged-out' })
					return
				}

				resolve({ kind: 'reconnect', reason: describeDisconnect(lastDisconnect) })
			}
		})
	})

	return { sock, saveCreds, result, initialSyncWait }
}

const safeEnd = async (sock: Socket): Promise<void> => {
	try {
		await sock.end(undefined)
	} catch {
		// already closed; nothing actionable in tests
	}
}

/**
 * Generic event-listener-with-timeout. `subscribe` registers a listener that
 * may call `emit(value)` once a match is found, and returns an unsubscribe
 * function. The first emit (or the timeout) cleans up before settling.
 */
const waitWithTimeout = <T>(
	subscribe: (emit: (value: T) => void) => () => void,
	timeoutMs: number,
	label: string
): Promise<T> =>
	new Promise<T>((resolve, reject) => {
		let unsubscribe: () => void = () => {}

		const cleanup = () => {
			clearTimeout(timer)
			unsubscribe()
		}

		const timer = setTimeout(() => {
			cleanup()
			reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`))
		}, timeoutMs)

		unsubscribe = subscribe(value => {
			cleanup()
			resolve(value)
		})
	})

const toError = (value: unknown): Error => (value instanceof Error ? value : new Error(String(value)))

const openConnection = async (
	config: ResolvedConfig
): Promise<{ sock: Socket; saveCreds: () => Promise<void>; meJid: string; meLid?: string }> => {
	for (;;) {
		const { sock, saveCreds, result, initialSyncWait } = await attemptConnect(config)

		if (result.kind === 'open') {
			// Socket open is not client ready. WA Web holds the composer through the
			// initial sync, and the mock phone replaces the primary Signal session
			// with every login history chunk, so a message sent before the last
			// chunk is decrypted encrypts the own-device copy against a session the
			// phone side has already replaced and the server rejects the stanza.
			try {
				await initialSyncWait.promise
			} catch (error) {
				await safeEnd(sock)
				throw error
			} finally {
				initialSyncWait.cleanup()
			}

			return { sock, saveCreds, meJid: result.meJid, meLid: result.meLid }
		}

		initialSyncWait.cleanup()

		await safeEnd(sock)

		if (result.kind === 'logged-out') {
			throw new Error('Logged out during e2e bring-up')
		}

		if (result.kind === 'error') {
			throw result.error
		}

		// pairing-handoff close: Baileys terminates the noise socket once paired, we re-open
		config.logger.debug({ reason: result.reason }, 'reconnecting after pairing handoff')
	}
}

/**
 * Baileys socket wrapped with e2e ergonomics: QR autoscan via bartender admin,
 * tmp auth dir per instance, and event/message wait helpers with timeouts.
 *
 *   const tc = await TestClient.connect()
 *   await tc.sock.sendMessage(tc.meJid, { text: 'hi' })
 *   await tc.waitForText('hi')
 *   await tc.cleanup()
 */
export class TestClient {
	groupJid?: string

	private constructor(
		readonly sock: Socket,
		readonly meJid: string,
		readonly meLid: string | undefined,
		readonly config: ResolvedConfig,
		private readonly saveCreds: () => Promise<void>
	) {}

	static async connect(opts: TestClientOptions = {}): Promise<TestClient> {
		const config = resolveConfig({ ...opts, pushName: opts.pushName ?? uniquePushName() })
		// Auto-generated dirs are always reset; caller-provided ones only on explicit opt-in.
		if (opts.resetAuthDir ?? !opts.authDir) {
			await rm(config.authDir, { recursive: true, force: true })
		}

		const { sock, saveCreds, meJid, meLid } = await openConnection(config)
		const client = new TestClient(sock, meJid, meLid, config, saveCreds)

		try {
			if (opts.resolveTestGroup) {
				await client.resolveTestGroup(opts.testGroupName)
			}

			return client
		} catch (error) {
			await client.cleanup()
			throw error
		}
	}

	get pushName(): string | undefined {
		return this.config.pushName
	}

	async resolveTestGroup(name = 'Baileys Group Test'): Promise<string | undefined> {
		const groups = await this.sock.groupFetchAllParticipating()
		this.groupJid = Object.values(groups).find(g => g.subject === name)?.id
		return this.groupJid
	}

	/** Wait for an event matching `predicate`, with a timeout that auto-detaches the listener. */
	waitForEvent<K extends keyof BaileysEventMap>(
		event: K,
		predicate: (data: BaileysEventMap[K]) => boolean,
		timeoutMs = DEFAULT_TIMEOUT_MS
	): Promise<BaileysEventMap[K]> {
		return waitWithTimeout<BaileysEventMap[K]>(
			emit => {
				const handler = (data: BaileysEventMap[K]) => {
					if (predicate(data)) emit(data)
				}

				this.sock.ev.on(event, handler)
				return () => this.sock.ev.off(event, handler)
			},
			timeoutMs,
			String(event)
		)
	}

	/** Wait for a single message inside `messages.upsert` matching `predicate`. */
	waitForMessage(predicate: MessagePredicate, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<WAMessageInfo> {
		return waitWithTimeout<WAMessageInfo>(
			emit => {
				const handler = ({ messages }: { messages: WAMessageInfo[] }) => {
					const hit = messages.find(predicate)
					if (hit) emit(hit)
				}

				this.sock.ev.on('messages.upsert', handler)
				return () => this.sock.ev.off('messages.upsert', handler)
			},
			timeoutMs,
			'message'
		)
	}

	waitForText(text: string, opts: { remoteJid?: string; timeoutMs?: number } = {}): Promise<WAMessageInfo> {
		return this.waitForMessage(
			msg =>
				(opts.remoteJid === undefined || msg.key?.remoteJid === opts.remoteJid) &&
				(msg.message?.conversation === text || msg.message?.extendedTextMessage?.text === text),
			opts.timeoutMs
		)
	}

	async cleanup(): Promise<void> {
		// In-flight signal session writes can race with cleanup; leave the tmp dir in place
		// (it's recreated fresh in connect()) so late writes don't ENOENT the test runner.
		this.sock.ev.off('creds.update', this.saveCreds)
		await safeEnd(this.sock)
	}
}
