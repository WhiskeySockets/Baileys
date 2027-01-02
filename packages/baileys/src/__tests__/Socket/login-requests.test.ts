import { jest } from '@jest/globals'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type {
	AuthenticationCreds,
	KeyPair,
	ReconnectContext,
	SignalDataSet,
	SignalKeyStore,
	UserFacingSocketConfig
} from '../../Types'
import type { BinaryNode } from '../../WABinary'

/** In-memory socket client: never connects, passes on every frame the socket sends */
class FakeSocketClient extends AbstractSocketClient {
	open = true
	onSend: (data: Uint8Array) => void = () => {}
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
	close() {
		this.open = false
	}
	send(data: Uint8Array | string, cb?: (err?: Error) => void) {
		this.onSend(typeof data === 'string' ? Buffer.from(data) : data)
		cb?.()
		return true
	}
}

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const validation = await import('../../Utils/validate-connection')
jest.unstable_mockModule('../../Utils/validate-connection', () => ({
	...validation,
	configureSuccessfulPairing: () => ({
		creds: { account: {}, me: { id: '1234567890:1@s.whatsapp.net' } },
		reply: { tag: 'iq', attrs: { id: 'pair', type: 'result' } }
	})
}))

const { DEFAULT_CONNECTION_CONFIG, INITIAL_PREKEY_COUNT } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { Curve, DEF_MEDIA_HOST, initAuthCreds } = await import('../../Utils')
const { decodeBinaryNode, getAllBinaryNodeChildren, S_WHATSAPP_NET } = await import('../../WABinary')

type Request = 'count' | 'upload' | 'active' | 'media_conn'
type Answer = BinaryNode[] | 'error' | 'none'

const REQUESTS: { [tag: string]: Request } = {
	count: 'count',
	registration: 'upload',
	active: 'active',
	media_conn: 'media_conn'
}

const countOf = (value: number): BinaryNode[] => [{ tag: 'count', attrs: { value: String(value) } }]

const mediaServer = (hostname: string): BinaryNode[] => [
	{ tag: 'media_conn', attrs: { auth: 'a', ttl: '3600' }, content: [{ tag: 'host', attrs: { hostname } }] }
]

const ANSWERS: Record<Request, Answer> = {
	count: countOf(800),
	upload: [],
	active: [],
	media_conn: [{ tag: 'media_conn', attrs: { auth: 'a', ttl: '3600' } }]
}

/** The Noise handshake never runs, so outgoing frames are unencrypted: [intro][3-byte length][node] */
const decodeSentFrame = async (frame: Uint8Array): Promise<BinaryNode> => {
	const introSize = frame.length - 3 === ((frame[0]! << 16) | (frame[1]! << 8) | frame[2]!) ? 0 : 4
	return decodeBinaryNode(Buffer.from(frame.subarray(introSize + 3)))
}

const undecryptable: BinaryNode = {
	tag: 'message',
	attrs: { from: '200000000000001@lid', id: 'RETRY1', type: 'text', t: '1700000000' },
	content: [{ tag: 'enc', attrs: { type: 'pkmsg', v: '2' }, content: Buffer.alloc(8) }]
}

const pause = (ms = 30) => new Promise(resolve => setTimeout(resolve, ms))

const waitFor = async (condition: () => boolean) => {
	for (const deadline = Date.now() + 10_000; !condition(); await pause(5)) {
		if (Date.now() > deadline) throw new Error('waited too long')
	}
}

const quietLogger = () => {
	const logger = {
		level: 'silent',
		child: () => logger,
		trace: jest.fn(),
		debug: jest.fn(),
		info: jest.fn(),
		warn: jest.fn<(obj: unknown, msg?: string) => void>(),
		error: jest.fn()
	}
	return logger
}

describe('the requests after a login', () => {
	let teardown: (() => Promise<void>) | undefined

	afterEach(async () => {
		jest.restoreAllMocks()
		await teardown?.()
		teardown = undefined
	})

	const setup = ({
		creds = initAuthCreds(),
		markOnlineOnConnect = false,
		uploaded = true,
		keySaved = true,
		answers = {},
		defaultQueryTimeoutMs = 300,
		beforeRead,
		onActive,
		config
	}: {
		creds?: AuthenticationCreds
		markOnlineOnConnect?: boolean
		uploaded?: boolean
		keySaved?: boolean
		answers?: Partial<Record<Request, Answer>>
		defaultQueryTimeoutMs?: number | null
		beforeRead?: () => Promise<void>
		/** Runs when the socket sends `active`, which is when the server starts to deliver messages */
		onActive?: (sock: ReturnType<typeof makeWASocket>) => Promise<unknown>
		config?: Partial<UserFacingSocketConfig>
	} = {}) => {
		creds.me = { id: '1234567890:1@s.whatsapp.net', name: 'Test User' }
		const saved = new Map<string, KeyPair>()
		if (uploaded) {
			creds.nextPreKeyId = creds.firstUnuploadedPreKeyId = 813
			if (keySaved) saved.set('812', Curve.generateKeyPair())
		}

		const keys = {
			get: async (type: string, ids: string[]) => {
				if (type === 'pre-key') await beforeRead?.()
				return Object.fromEntries(ids.flatMap(id => (type === 'pre-key' && saved.has(id) ? [[id, saved.get(id)]] : [])))
			},
			set: async (data: SignalDataSet) => {
				for (const [id, key] of Object.entries(data['pre-key'] ?? {})) {
					if (key) saved.set(id, key)
					else saved.delete(id)
				}
			}
		} as unknown as SignalKeyStore
		const sock = makeWASocket({
			...DEFAULT_CONNECTION_CONFIG,
			auth: { creds, keys },
			markOnlineOnConnect,
			defaultQueryTimeoutMs: defaultQueryTimeoutMs ?? undefined,
			...config
		})
		teardown = () => sock.end(undefined)

		const log: string[] = []
		const sessions: BinaryNode[] = []
		sock.ev.on('connection.update', ({ connection }) => {
			if (connection === 'open') log.push('open')
		})
		const held: { request: Request; reply: () => void }[] = []
		let holding: Request[] = []
		const ws = sock.ws as unknown as FakeSocketClient
		ws.onSend = data => {
			void (async () => {
				const node = await decodeSentFrame(data)
				if (node.tag === 'ib' && getAllBinaryNodeChildren(node)[0]?.tag === 'unified_session') sessions.push(node)
				const request = REQUESTS[getAllBinaryNodeChildren(node)[0]?.tag ?? '']
				if (node.tag !== 'iq' || !request) return
				log.push(request)
				if (request === 'active') await onActive?.(sock)
				const answer = answers[request] ?? ANSWERS[request]
				if (answer === 'none') return
				const reply = () => {
					log.push(`${request} answered`)
					const attrs = { id: node.attrs.id!, from: S_WHATSAPP_NET, type: answer === 'error' ? 'error' : 'result' }
					const content = answer === 'error' ? [{ tag: 'error', attrs: { code: '500', text: 'no' } }] : answer
					sock.ws.emit(`TAG:${node.attrs.id}`, { tag: 'iq', attrs, content })
				}

				if (holding.includes(request)) held.push({ request, reply })
				else reply()
			})()
		}

		return {
			sock,
			log,
			sessions,
			creds,
			saved,
			login: (attrs: Record<string, string> = {}) => sock.ws.emit('CB:success', { tag: 'success', attrs }),
			/** Keeps the answers back from now on. Returns a function that gives them. */
			hold: (...requests: Request[]) => {
				holding = requests.length ? requests : (Object.keys(ANSWERS) as Request[])
				return () => {
					holding = []
					for (const { reply } of held.splice(0)) reply()
				}
			},
			opened: () => waitFor(() => log.includes('open')),
			/** The requests that have to go out one after the other */
			steps: () => log.filter(entry => entry in ANSWERS && entry !== 'media_conn')
		}
	}

	const pair = async () => {
		const { sock, creds } = setup({ uploaded: false })
		creds.me = undefined
		sock.ws.emit('CB:iq,,pair-success', { tag: 'iq', attrs: {} })
		await waitFor(() => !!creds.account)
		await sock.end(undefined)
		return creds
	}

	it('uploads without asking for the count on the first login after pairing, and asks for it on the next one', async () => {
		const creds = await pair()
		const { login, hold, log, steps, opened, sock } = setup({ creds, uploaded: false })
		const release = hold('upload')
		login()
		await waitFor(() => log.includes('upload') || log.includes('open'))
		expect(steps()).toEqual(['upload'])
		expect(log).not.toContain('open')
		release()
		await opened()
		expect(steps()).toEqual(['upload', 'active'])
		expect(creds.nextPreKeyId).toBe(1 + INITIAL_PREKEY_COUNT)

		await sock.disconnect()
		log.length = 0
		void sock.connect().catch(() => {})
		login()
		await opened()
		expect(steps()).toEqual(['count', 'active'])
	})

	it('asks for the count when the paired account was restored from a store', async () => {
		const creds = await pair()
		creds.account = { ...creds.account }
		const { login, steps, opened } = setup({ creds, uploaded: false, answers: { count: countOf(0) } })
		login()
		await opened()
		expect(steps()).toEqual(['count', 'upload', 'active'])
	})

	it('saves the keys before the upload goes out, and asks for the count on the next connection', async () => {
		const creds = await pair()
		const { login, hold, log, steps, saved, sock } = setup({ creds, uploaded: false })
		const release = hold('upload')
		login()
		await waitFor(() => log.includes('upload'))

		expect(saved.size).toBe(INITIAL_PREKEY_COUNT)
		expect(creds.pendingPreKeyUpload).toBeTruthy()
		expect(log).not.toContain('open')

		await sock.disconnect()
		release()
		await pause()
		expect(log).not.toContain('open')
		expect(creds.pendingPreKeyUpload).toBeTruthy()

		log.length = 0
		void sock.connect().catch(() => {})
		login()
		await waitFor(() => log.includes('open'))
		expect(steps()).toEqual(['count', 'active'])
	})

	it('keeps the keys and pendingPreKeyUpload when the server refuses the upload', async () => {
		const creds = await pair()
		const { login, log, steps, saved, opened } = setup({
			creds,
			uploaded: false,
			answers: { upload: 'error' }
		})
		login()
		await opened()
		expect(steps()).toEqual(['upload', 'active'])
		expect(saved.size).toBe(INITIAL_PREKEY_COUNT)
		expect(creds.pendingPreKeyUpload).toBeTruthy()
		expect(log.filter(entry => entry === 'open')).toHaveLength(1)
	})

	it.each([true, false])('shares one session on open with markOnlineOnConnect set to %s', async markOnlineOnConnect => {
		const { login, opened, sessions, sock } = setup({ markOnlineOnConnect })
		login()
		await opened()
		await new Promise(resolve => setImmediate(resolve))
		expect(sessions).toHaveLength(1)

		await sock.sendPresenceUpdate('available')
		expect(sessions).toHaveLength(2)
	})

	it('emits creds.update for the LID only when it differs, and always for uploaded keys', async () => {
		const { sock, creds, login, opened } = setup()
		creds.me = { id: '15550001111@s.whatsapp.net', lid: '12345@lid' }
		const updates: Array<Partial<AuthenticationCreds>> = []
		sock.ev.on('creds.update', update => updates.push(update))

		login({ lid: '12345@lid' })
		await opened()
		expect(updates).toEqual([])

		await sock.disconnect()
		void sock.connect().catch(() => {})
		login({ lid: '99999@lid' })
		await waitFor(() => updates.length === 1)
		expect(updates[0]).toEqual({ me: { id: '15550001111@s.whatsapp.net', lid: '99999@lid' } })
		await sock.end(undefined)

		const fresh = setup({ uploaded: false, answers: { count: countOf(0) } })
		fresh.creds.me = { id: '15550001111@s.whatsapp.net', lid: '12345@lid' }
		const freshUpdates: Array<Partial<AuthenticationCreds>> = []
		fresh.sock.ev.on('creds.update', update => freshUpdates.push(update))
		fresh.login({ lid: '12345@lid' })
		await fresh.opened()
		expect(freshUpdates.some(u => u.nextPreKeyId !== undefined)).toBe(true)
		expect(freshUpdates.some(u => u.me !== undefined)).toBe(false)
	})

	it('include the media servers while the pre-keys are still being checked', async () => {
		const { login, hold, log, opened } = setup()
		const release = hold()

		login()
		await new Promise(resolve => setImmediate(resolve))

		expect([...log].sort()).toEqual(['count', 'media_conn'])
		release()
		await opened()
	})

	it.each([
		['has enough keys', {}, ['count', 'active']],
		['is new', { uploaded: false, answers: { count: countOf(0) } }, ['count', 'upload', 'active']],
		['has few keys left', { answers: { count: countOf(2) } }, ['count', 'upload', 'active']],
		['has lost its newest key', { keySaved: false }, ['count', 'upload', 'active']]
	])('send `active` after the pre-keys are in order, if the account %s', async (_, options, expected) => {
		const { login, log, steps, opened } = setup(options)

		login()
		await opened()

		expect(steps()).toEqual(expected)
		const [stepBefore] = expected.slice(-2)
		expect(log.indexOf(`${stepBefore} answered`)).toBeLessThan(log.indexOf('active'))
		expect(log.indexOf(`${stepBefore} answered`)).toBeLessThan(log.indexOf('open'))
	})

	it.each([
		['on', 60_000],
		['off', null]
	])(
		'open the connection before `active` is answered (time limit of requests %s)',
		async (_, defaultQueryTimeoutMs) => {
			const { login, hold, log, opened } = setup({ defaultQueryTimeoutMs })
			const release = hold('active')

			login()
			await opened()
			await waitFor(() => log.includes('active'))
			expect(log).not.toContain('active answered')

			release()
			await pause()
			expect(log.filter(entry => entry === 'open')).toHaveLength(1)
		}
	)

	it('send `active` before anything an app sends once the connection is open', async () => {
		const { sock, login, hold } = setup()
		hold('active')
		const ws = sock.ws as unknown as FakeSocketClient
		const { onSend } = ws
		const sent: Uint8Array[] = []
		ws.onSend = data => {
			sent.push(data)
			onSend(data)
		}

		let answer: Promise<BinaryNode> | undefined
		sock.ev.on('connection.update', ({ connection }) => {
			if (connection !== 'open') return
			answer = sock.query({
				tag: 'iq',
				attrs: { id: 'APP1', to: S_WHATSAPP_NET, type: 'get', xmlns: 'app' },
				content: [{ tag: 'app', attrs: {} }]
			})
		})

		login()
		await waitFor(() => answer !== undefined)
		sock.ws.emit('TAG:APP1', { tag: 'iq', attrs: { id: 'APP1', from: S_WHATSAPP_NET, type: 'result' } })

		// the answer to the app doesn't depend on the one to `active`
		await expect(answer).resolves.toMatchObject({ attrs: { id: 'APP1' } })
		const nodes = await Promise.all(sent.map(decodeSentFrame))
		const tags = nodes.map(node => getAllBinaryNodeChildren(node)[0]?.tag)
		expect(tags).toContain('active')
		expect(tags.indexOf('active')).toBeLessThan(tags.indexOf('app'))
	})

	it.each(['error', 'none'] as const)('still warn if `active` gets the answer: %s', async answer => {
		const logger = quietLogger()
		const { login, opened } = setup({ answers: { active: answer }, config: { logger } })

		login()
		await opened()

		const warnings = () => logger.warn.mock.calls.filter(([, text]) => text === 'failed to send initial passive iq')
		await waitFor(() => warnings().length > 0)
		await pause()
		expect(warnings()).toHaveLength(1)
	})

	it.each([
		['before `active` is answered', true, [1, 2, 3], false],
		['after `active` is answered', false, [1, 1, 1], false],
		['after `active` is answered, with a listener that throws', false, [1, 1, 1], true]
	])('count the reconnects if each connection ends %s', async (_, unanswered, expected, throws) => {
		const attempts: number[] = []
		const reconnect = ({ attempt }: ReconnectContext) => {
			attempts.push(attempt)
			return 1
		}

		const { sock, login, hold, log, opened } = setup({ config: { autoConnect: false, reconnect } })
		if (unanswered) hold('active')
		sock.ev.on('connection.update', ({ connection }) => {
			if (throws && connection === 'open') throw new Error('from the app')
		})
		const ws = sock.ws as unknown as FakeSocketClient
		const connect = jest.spyOn(ws, 'connect')
		void sock.connect().catch(() => {})

		for (const [round] of expected.entries()) {
			await waitFor(() => connect.mock.calls.length === round + 1)
			log.length = 0
			login()
			await opened()
			await waitFor(() => log.includes(unanswered ? 'active' : 'active answered'))
			await pause()
			ws.close()
			ws.emit('close')
			await waitFor(() => attempts.length === round + 1)
		}

		expect(attempts).toEqual(expected)
	})

	it('do not reset the reconnect count when a drop right after `open` aborts `active` with a longer backoff', async () => {
		const attempts: number[] = []
		const reconnect = ({ attempt }: ReconnectContext) => {
			attempts.push(attempt)
			return 25
		}

		const { sock, login, hold, log, opened } = setup({ config: { autoConnect: false, reconnect } })
		hold('active')
		const ws = sock.ws as unknown as FakeSocketClient
		const connect = jest.spyOn(ws, 'connect')
		void sock.connect().catch(() => {})

		for (const round of [0, 1, 2]) {
			await waitFor(() => connect.mock.calls.length === round + 1)
			log.length = 0
			login()
			await opened()
			await waitFor(() => log.includes('active'))
			ws.close()
			ws.emit('close')
			await waitFor(() => attempts.length === round + 1)
		}

		expect(attempts).toEqual([1, 2, 3])
	})

	it('deliver a message exactly once when the connection drops right after `open` before `active` is answered', async () => {
		const { proto } = await import('../../../WAProto/index.js')
		const { sock, login, hold, log, opened } = setup({
			config: { autoConnect: false, reconnect: false }
		})
		hold('active')
		const ws = sock.ws as unknown as FakeSocketClient
		let releaseDecrypt!: () => void
		const decryptGate = new Promise<void>(resolve => (releaseDecrypt = resolve))
		let decryptedCount = 0
		sock.signalRepository.decryptMessage = async ({ ciphertext }) => {
			decryptedCount++
			if (decryptedCount === 1) await decryptGate
			return Buffer.concat([
				proto.Message.encode({ conversation: Buffer.from(ciphertext).toString() }).finish(),
				Buffer.from([1])
			])
		}

		const delivered: string[] = []
		const updates: string[] = []
		sock.ev.on('messages.upsert', ({ messages }) => {
			for (const msg of messages) {
				if (msg.key.id) delivered.push(msg.key.id)
			}
		})
		sock.ev.on('connection.update', ({ connection }) => {
			if (connection === 'open' || connection === 'close') updates.push(connection)
		})

		const msg1: BinaryNode = {
			tag: 'message',
			attrs: { id: 'DROP-AFTER-OPEN-1', from: '200000000000001@lid', type: 'text', t: '1700000000' },
			content: [{ tag: 'enc', attrs: { type: 'msg', v: '2' }, content: Buffer.from('hello-1') }]
		}
		const msg2: BinaryNode = {
			tag: 'message',
			attrs: { id: 'DROP-AFTER-OPEN-2', from: '200000000000001@lid', type: 'text', t: '1700000001' },
			content: [{ tag: 'enc', attrs: { type: 'msg', v: '2' }, content: Buffer.from('hello-2') }]
		}

		void sock.connect().catch(() => {})
		login()
		await opened()
		await waitFor(() => log.includes('active'))

		// Two messages arrive right after `open` while `active` is still unanswered; drop mid-decrypt of msg1
		ws.emit('CB:message', msg1)
		ws.emit('CB:message', msg2)
		await waitFor(() => decryptedCount === 1)
		ws.close()
		ws.emit('close')
		releaseDecrypt()
		await waitFor(() => updates.includes('close'))
		sock.ev.flush()

		// msg1 was already decrypting and must reach the app before close; msg2 is left for the server to redeliver
		expect(updates).toEqual(['open', 'close'])
		expect(delivered).toEqual(['DROP-AFTER-OPEN-1'])
		expect(decryptedCount).toBe(1)
	})

	it('reads only the upload range when the server already needs more keys', async () => {
		const beforeRead = jest.fn(async () => {})
		const { login, opened, steps } = setup({ answers: { count: countOf(5) }, beforeRead })

		login()
		await opened()

		expect(steps()).toEqual(['count', 'upload', 'active'])
		expect(beforeRead).toHaveBeenCalledTimes(1)
	})

	it.each(
		(['count', 'active', 'media_conn'] as const).flatMap(request => [
			[request, 'error'] as const,
			[request, 'none'] as const
		])
	)('let the connection open once if %s gets the answer: %s', async (request, answer) => {
		const { login, log, steps, opened } = setup({ answers: { [request]: answer } })

		login()
		await opened()
		await pause()

		expect(steps()).toEqual(['count', 'active'])
		expect(log.filter(entry => entry === 'open')).toHaveLength(1)
	})

	it('do not go on after the connection has ended', async () => {
		const { sock, login, hold, log } = setup({ answers: { count: countOf(2) } })
		const release = hold()
		login()
		await waitFor(() => log.length === 2)

		await sock.end(undefined)
		release()
		await pause()

		for (const entry of ['upload', 'active', 'open']) expect(log).not.toContain(entry)
	})

	it.each([true, false])(
		'do not resume an old login on a new connection after reading the store (key saved %s)',
		async keySaved => {
			let release!: () => void
			const reading = new Promise<void>(resolve => (release = resolve))
			const beforeRead = jest.fn(() => reading)
			const { sock, login, log } = setup({ keySaved, beforeRead })
			login()
			await waitFor(() => beforeRead.mock.calls.length > 0)
			await sock.disconnect()
			void sock.connect().catch(() => {})
			const generated = jest.spyOn(Curve, 'generateKeyPair')
			const { nextPreKeyId } = sock.authState.creds
			release()
			await new Promise(resolve => setImmediate(resolve))

			expect(generated).not.toHaveBeenCalled()
			expect(sock.authState.creds.nextPreKeyId).toBe(nextPreKeyId)
			for (const entry of ['upload', 'active', 'open']) expect(log).not.toContain(entry)
		}
	)

	it.each([
		['before the request is sent', async () => {}],
		['before it is answered', () => pause()],
		[
			'after it is answered',
			(release: () => void) =>
				pause()
					.then(release)
					.then(() => pause())
		]
	])('ask for the media servers again if the last connection ended %s', async (_, untilEnd) => {
		const { sock, login, hold, log, opened } = setup()
		const release = hold('media_conn')
		login()
		await untilEnd(release)
		await sock.disconnect()
		release()
		await pause()
		log.length = 0

		void sock.connect().catch(() => {})
		login()
		await opened()
		await sock.refreshMediaConn()

		expect(log.filter(entry => entry === 'media_conn')).toHaveLength(1)
	})

	it.each(['succeeded', 'failed'])('do not wait for the media servers after `active` %s', async outcome => {
		const { login, log, opened } = setup({
			answers: { active: outcome === 'failed' ? 'error' : [], media_conn: 'none' },
			// a caller can turn the time limit of requests off
			defaultQueryTimeoutMs: null
		})

		login()

		await opened()
		expect(log).toContain('media_conn')
	})

	it.each([
		['off', null, false],
		['off', null, true],
		['shorter', 50, false],
		['shorter', 50, true]
	])(
		'let an upload ask again if the media servers were never sent (time limit of requests %s: %s, forced: %s)',
		async (_, defaultQueryTimeoutMs, forced) => {
			const { setTimeout: realSetTimeout } = globalThis
			if (defaultQueryTimeoutMs === null) {
				// only the limit of the login's own request passes sooner
				jest
					.spyOn(globalThis, 'setTimeout')
					.mockImplementation(((run: () => void, ms?: number) =>
						realSetTimeout(run, ms === 10_000 ? 50 : ms)) as typeof setTimeout)
			}

			const answers: Partial<Record<Request, Answer>> = { media_conn: 'none' }
			const { sock, login, log, opened } = setup({ answers, defaultQueryTimeoutMs })
			login()
			await opened()
			answers.media_conn = mediaServer('mmg-one.whatsapp.net')

			const { hosts } = await sock.refreshMediaConn(forced)

			expect(hosts[0]!.hostname).toBe('mmg-one.whatsapp.net')
			expect(log.filter(entry => entry === 'media_conn')).toHaveLength(2)
		}
	)

	it('use the media server of the current connection only', async () => {
		const answers: Partial<Record<Request, Answer>> = { media_conn: mediaServer('mmg-one.whatsapp.net') }
		const { sock, login, log, opened } = setup({ answers })
		login()
		await opened()
		await pause()
		expect(sock.getMediaHost()).toBe('mmg-one.whatsapp.net')

		await sock.disconnect()
		// downloads of the ended connection can still be running
		expect(sock.getMediaHost()).toBe('mmg-one.whatsapp.net')
		answers.media_conn = 'error'
		log.length = 0
		void sock.connect().catch(() => {})
		login()
		await opened()
		await pause()

		expect(log).toContain('media_conn answered')
		expect(sock.getMediaHost()).toBe(DEF_MEDIA_HOST)
	})

	it('ignore a media server that arrives as its connection is replaced', async () => {
		const { sock, login, hold, log } = setup({ answers: { media_conn: mediaServer('mmg-one.whatsapp.net') } })
		const release = hold('media_conn')
		login()
		await waitFor(() => log.includes('media_conn'))
		await pause()

		release()
		void sock.disconnect()
		void sock.connect().catch(() => {})
		await pause()

		expect(log).toContain('media_conn answered')
		expect(sock.getMediaHost()).toBe(DEF_MEDIA_HOST)
	})

	it('replace a missing key before a retry receipt can hide that it is missing', async () => {
		const retried = jest.fn()
		const { login, log, hold, creds, steps, opened } = setup({
			keySaved: false,
			onActive: async sock => {
				await sock.sendRetryRequest(undecryptable, true)
				retried()
			}
		})
		creds.account = {
			details: Buffer.alloc(1),
			accountSignatureKey: Buffer.alloc(32, 1),
			accountSignature: Buffer.alloc(64, 2),
			deviceSignature: Buffer.alloc(64, 3)
		}
		const release = hold('count')

		login()
		await pause(100)
		release()
		await opened()

		expect(retried).toHaveBeenCalledTimes(1)
		expect(steps()).toEqual(['count', 'upload', 'active'])
		expect(log.indexOf('upload answered')).toBeLessThan(log.indexOf('active'))
	})

	it('shares on login even if an application open listener throws', async () => {
		const { login, opened, sessions, sock } = setup({ markOnlineOnConnect: true })
		sock.ev.on('connection.update', ({ connection }) => {
			if (connection === 'open') throw new Error('application failed')
		})
		login()
		await opened()
		await new Promise(resolve => setImmediate(resolve))
		expect(sessions).toHaveLength(1)
	})
})
