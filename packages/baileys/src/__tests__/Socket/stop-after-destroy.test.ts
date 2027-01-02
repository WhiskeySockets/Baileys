import { Boom } from '@hapi/boom'
import { jest } from '@jest/globals'
import { isDeepStrictEqual } from 'node:util'
import P from 'pino'
import { proto } from '../../../WAProto/index.js'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type {
	SignalAuthState,
	SignalDataSet,
	SignalDataTypeMap,
	SignalKeyStore,
	SignalKeyStoreWithRecordTransaction,
	SignalRepositoryWithLIDStore,
	UserFacingSocketConfig
} from '../../Types'
import { type BinaryNode, decodeBinaryNode } from '../../WABinary'

/** a server that accepts every connection and answers nothing after the handshake */
class FakeSocketClient extends AbstractSocketClient {
	open = false
	attempts = 0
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
		this.attempts++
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
const { initAuthCreds } = await import('../../Utils/auth-utils')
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

const setup = async (config: Partial<UserFacingSocketConfig> = {}, waitForHandshake = true) => {
	const { state, clear } = await makeSession()
	if (config.auth) Object.assign(state, config.auth)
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
	const connections: string[] = []
	sock.ev.on('connection.update', ({ connection }) => {
		if (connection) connections.push(connection)
		if (connection === 'close') seen.push('close')
	})

	let finishDecryption!: () => void
	void new Promise<void>(resolve => (finishDecryption = resolve))
	const decrypted: string[] = []
	if (config.autoConnect === false) sock.connect().catch(() => {})
	if (waitForHandshake) {
		await until(() => ws.frames >= 2)
		await sleep(5)
		sock.ev.flush()
	}

	return {
		sock,
		ws,
		seen,
		connections,
		decrypted,
		storeCalls,
		logger,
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

const turn = () => new Promise<void>(resolve => setImmediate(resolve))

const pastDeadline = async <T>(end: () => Promise<T>) => {
	jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] })
	try {
		const closing = end()
		await turn()
		jest.advanceTimersByTime(10_000)
		await turn()
		return await closing
	} finally {
		jest.useRealTimers()
	}
}

type Setup = Awaited<ReturnType<typeof setup>>

const { makeLibSignalRepository } = await import('../../Signal/libsignal')
const { addTransactionCapability } = await import('../../Utils/auth-utils')
const { Curve, generateSignalPubKey } = await import('../../Utils/crypto')
const logger = P({ level: 'silent' })

const makeMemoryKeyStore = (): SignalKeyStore => {
	const data: { [type: string]: { [id: string]: unknown } } = {}

	return {
		get: async (type, ids) => {
			const bucket = data[type] || {}
			const out: { [id: string]: SignalDataTypeMap[typeof type] } = {}
			for (const id of ids) {
				const value = bucket[id]
				if (value !== undefined && value !== null) {
					out[id] = value as SignalDataTypeMap[typeof type]
				}
			}

			return out
		},
		set: async (update: SignalDataSet) => {
			for (const type of Object.keys(update)) {
				data[type] ||= {}
				const bucket = update[type as keyof SignalDataSet]!
				for (const id of Object.keys(bucket)) {
					const value = (bucket as Record<string, unknown>)[id]
					if (value === null) {
						delete data[type]![id]
					} else {
						data[type]![id] = value
					}
				}
			}
		}
	}
}

const makeParty = () => {
	const creds = initAuthCreds()
	const auth: SignalAuthState = {
		creds,
		keys: addTransactionCapability(makeMemoryKeyStore(), logger, {
			maxCommitRetries: 1,
			delayBetweenTriesMs: 1
		})
	}

	return { auth, repository: makeLibSignalRepository(auth, logger) }
}

/**
 * messages-recv matches the decrypt failure text exactly to decide between
 * ACKing a redelivered stanza (487) and asking the peer to resend. The bridge
 * reports a replayed ciphertext as `DuplicatedMessage(chain, counter)` instead
 * of the JS libsignal wording, so the repository normalizes it — otherwise
 * every duplicate drives a retry loop.
 */
const bobJid = '5511900000002@s.whatsapp.net'

const establish = async () => {
	const alice = makeParty()
	const bob = makeParty()

	// Alice opens a session towards Bob from Bob's published bundle.
	const bobPreKeyId = 1
	const preKeyPair = Curve.generateKeyPair()
	await bob.auth.keys.set({ 'pre-key': { [bobPreKeyId]: preKeyPair } })

	await alice.repository.injectE2ESession({
		jid: bobJid,
		session: {
			registrationId: bob.auth.creds.registrationId,
			identityKey: generateSignalPubKey(bob.auth.creds.signedIdentityKey.public),
			preKey: { keyId: bobPreKeyId, publicKey: generateSignalPubKey(preKeyPair.public) },
			signedPreKey: {
				keyId: bob.auth.creds.signedPreKey.keyId,
				publicKey: generateSignalPubKey(bob.auth.creds.signedPreKey.keyPair.public),
				signature: bob.auth.creds.signedPreKey.signature
			}
		} as never
	})

	return { alice, bob }
}

const aliceJid = '5511900000001@lid'
const alicePn = '15550000002@s.whatsapp.net'
const group = '120363000000000001@g.us'
const loggedOut = new Boom('logged out', { statusCode: 401 })

/** a socket whose reads of one key type wait behind another read, and a message that needs such a read */
const prepare = async (kind: 'direct' | 'group' | 'both' | 'migration', config: Record<string, unknown> = {}) => {
	const { alice, bob } = await establish()
	const body = encodeWAMessage({ conversation: 'text' })
	const post =
		kind === 'direct' || kind === 'migration'
			? undefined
			: await alice.repository.encryptGroupMessage({ group, meId: aliceJid, data: body })
	if (kind === 'migration') {
		const first = await alice.repository.encryptMessage({ jid: bobJid, data: body })
		await bob.repository.decryptMessage({ jid: alicePn, ...first })
	}

	const pairwise = await alice.repository.encryptMessage({
		jid: bobJid,
		data: post
			? encodeWAMessage({
					senderKeyDistributionMessage: {
						groupId: group,
						axolotlSenderKeyDistributionMessage: post.senderKeyDistributionMessage
					}
				})
			: body
	})
	if (kind === 'group') {
		await bob.repository.processSenderKeyDistributionMessage({
			authorJid: aliceJid,
			item: { groupId: group, axolotlSenderKeyDistributionMessage: post!.senderKeyDistributionMessage }
		})
	}

	const encs = [
		...(kind === 'group' ? [] : [{ tag: 'enc', attrs: { type: pairwise.type, v: '2' }, content: pairwise.ciphertext }]),
		...(post ? [{ tag: 'enc', attrs: { type: 'skmsg', v: '2' }, content: post.ciphertext }] : [])
	]
	const node = (attrs = {}): BinaryNode => ({
		tag: 'message',
		attrs: {
			id: 'MSG',
			type: 'text',
			t: '1800000000',
			from: post ? group : aliceJid,
			...(post ? { participant: aliceJid } : {}),
			...attrs
		},
		content: encs
	})
	const type = post ? 'sender-key' : 'session'
	let release!: () => void
	const wait = new Promise<void>(resolve => (release = resolve))
	const saved: string[] = []
	const reads: string[] = []
	const auth = {
		creds: { ...bob.auth.creds, me: { id: bobJid, lid: '9990001@lid', name: 'tester' } },
		keys: {
			get: async (t: string, ids: string[]) => {
				if (ids[0] === 'block') {
					await wait
					return {}
				}

				if (store.isBroken) throw new Error('store failed')
				reads.push(t)
				const rows = await bob.auth.keys.get(t as never, ids)
				await store.onRead?.(t)
				return rows
			},
			set: async (update: object) => {
				await store.onSave?.()
				await bob.auth.keys.set(update as never)
				saved.push(...Object.keys(update))
			}
		}
	}
	const visible: string[] = []
	const open = async (waitForHandshake = true) => {
		const opened = await setup(
			{
				auth,
				autoPlaceholderResendEnabled: false,
				retryRequestDelayMs: 0,
				...config
			} as never,
			waitForHandshake
		)
		opened.sock.ev.on('messages.upsert', ({ messages }) => {
			for (const { message } of messages) if (message?.conversation) visible.push(message.conversation)
		})
		return opened
	}

	const errors: unknown[] = []
	const infos: unknown[][] = []
	const store: { isBroken: boolean; onRead?: (type: string) => void | Promise<void>; onSave?: () => Promise<void> } = {
		isBroken: false
	}
	const first = await open()
	first.logger.error = ((...args: unknown[]) => errors.push(args[1])) as never
	first.logger.info = ((...args: unknown[]) => infos.push(args)) as never
	const keys = first.sock.authState.keys as SignalKeyStoreWithRecordTransaction
	const block = keys.transactWith({ records: [{ type, id: 'block' }] }, async () => keys.get(type, ['block']))
	await turn()
	let next: Setup | undefined
	return {
		first,
		node,
		saved,
		reads,
		visible,
		errors,
		infos,
		store,
		bob,
		alice,
		replies: (socket: Setup) =>
			socket.ws.sent
				.filter(({ attrs }) => attrs.id === 'MSG')
				.map(({ tag, attrs }) => [tag, attrs.type, attrs.error].filter(Boolean).join(' ')),
		receive: async (attrs = {}) => {
			const work = first.ws.listeners('CB:message')[0]!(node(attrs))
			for (let i = 0; i < 20; i++) await turn()
			return work
		},
		release: async () => {
			release()
			await block
			for (let i = 0; i < 20; i++) await turn()
			await sleep(20)
		},
		startReplacement: async () => (next = await open(false)),
		redeliver: async (attrs = {}) => {
			next ??= await open()
			await next.ws.listeners('CB:message')[0]!(node(attrs))
			await sleep(30)
			next.sock.ev.flush()
			return next
		},
		teardown: async () => {
			release()
			await first.teardown()
			await next?.teardown()
			alice.repository.close?.()
			bob.repository.close?.()
		}
	}
}

/** Hold the first transaction after decryption until the test allows the write. */
const pauseSave = async (test: Awaited<ReturnType<typeof prepare>>) => {
	let save!: () => void
	const saving = new Promise<void>(resolve => (save = resolve))
	await test.release()
	test.store.onSave = () => {
		test.store.onSave = undefined
		return saving
	}

	void test.receive()
	await until(() => !test.store.onSave)
	return save
}

describe('a message that still waits for a key when its socket is destroyed', () => {
	it.each([
		{ from: aliceJid, sender_pn: alicePn },
		{ from: alicePn, sender_lid: aliceJid }
	])('does not move a stale session over the one saved by the next socket ($from)', async attrs => {
		const test = await prepare('migration')
		let resume!: () => void
		const paused = new Promise<void>(resolve => (resume = resolve))
		try {
			await test.release()
			test.store.onRead = async type => {
				if (type !== 'session') return
				test.store.onRead = undefined
				await paused
			}

			const old = test.receive(attrs)
			await until(() => !test.store.onRead)
			await test.first.sock.end(undefined)
			const next = await test.redeliver(attrs)
			expect(test.visible).toEqual(['text'])
			expect(test.replies(next)).toEqual(['receipt inactive'])
			const id = test.bob.repository.jidToSignalProtocolAddress(aliceJid)
			const session = async () => (await test.bob.auth.keys.get('session', [id]))[id]
			const saved = await session()
			expect(saved).toBeDefined()
			test.saved.length = 0
			resume()
			await old
			expect(isDeepStrictEqual(await session(), saved)).toBe(true)
			expect(test.saved).toEqual([])
			expect(test.replies(test.first)).toEqual([])
			expect(test.errors).toEqual([])
			expect(test.visible).toEqual(['text'])
		} finally {
			resume()
			await test.teardown()
		}
	})

	it.each([
		{ from: aliceJid, sender_pn: alicePn },
		{ from: alicePn, sender_lid: aliceJid }
	])('does not save the LID of a sender without a session over a newer one ($from)', async attrs => {
		const test = await prepare('direct')
		let resume!: () => void
		const paused = new Promise<void>(resolve => (resume = resolve))
		try {
			await test.release()
			test.store.onRead = async type => {
				if (type !== 'session') return
				test.store.onRead = undefined
				await paused
			}

			const old = test.receive(attrs)
			await until(() => !test.store.onRead)
			await test.first.sock.end(undefined)
			await test.bob.repository.lidMapping.storeLIDPNMappings([{ pn: alicePn, lid: '77777@lid' }])
			resume()
			await old
			expect(
				await test.bob.auth.keys.get('lid-mapping', ['15550000002', '77777_reverse', '5511900000001_reverse'])
			).toEqual({ '15550000002': '77777', '77777_reverse': '15550000002' })
			expect(test.saved).toEqual([])
			expect(test.errors).toEqual([])
		} finally {
			resume()
			await test.teardown()
		}
	})

	it.each(['direct', 'group'] as const)('is left unanswered for the next socket (%s)', async kind => {
		const test = await prepare(kind)
		try {
			void test.receive()
			await sleep(20)
			await pastDeadline(() => test.first.sock.end(undefined))
			await test.release()
			expect(test.saved).toEqual([])
			expect(test.replies(test.first)).toEqual([])
			expect(test.errors).toEqual([])
			const next = await test.redeliver()
			expect(test.visible).toEqual(['text'])
			expect(test.replies(next)).toEqual(['receipt inactive'])
		} finally {
			await test.teardown()
		}
	})

	it('is counted in one line for its connection', async () => {
		const test = await prepare('direct')
		try {
			for (const from of ['1@lid', '2@lid', '3@lid']) void test.receive({ from })
			await sleep(20)
			await pastDeadline(() => test.first.sock.end(undefined))
			await test.release()
			expect(test.errors).toEqual([])
			expect(test.infos.filter(([, text]) => text === 'left undecrypted messages for the next socket')).toEqual([
				[{ messages: 3 }, 'left undecrypted messages for the next socket']
			])
		} finally {
			await test.teardown()
		}
	})

	it.each([true, false])('does not hide a store that fails (socket destroyed: %s)', async isDestroyed => {
		const test = await prepare('direct')
		try {
			void test.receive()
			await sleep(20)
			test.store.isBroken = true
			if (isDestroyed) await pastDeadline(() => test.first.sock.end(undefined))
			await test.release()
			expect(test.errors).toEqual(
				expect.arrayContaining(['transactWith failed, rolling back', 'failed to decrypt message'])
			)
		} finally {
			await test.teardown()
		}
	})

	describe.each(['another login', 'the same login'])('when a store callback sends with %s', login => {
		it.each(['at once', 'after the end'])('keeps what it saves and still leaves the message (%s)', async when => {
			const test = await prepare('direct')
			const other = makeParty()
			let start!: () => void
			const wait = new Promise<void>(resolve => (start = resolve))
			let sent: Promise<Uint8Array> | undefined
			const repository = login === 'another login' ? other.repository : test.first.sock.signalRepository
			const { keys } = login === 'another login' ? other.auth : test.bob.auth
			const send = async () => {
				if (when === 'after the end') await wait
				const { ciphertext } = await repository.encryptGroupMessage({
					group,
					meId: '1111111@lid',
					data: new Uint8Array([1])
				})
				return ciphertext
			}

			try {
				test.store.onRead = type => {
					if (type === 'identity-key') sent ??= send()
				}

				void test.receive()
				await until(() => !!sent)
				if (when === 'at once') await sent
				await pastDeadline(() => test.first.sock.end(undefined))
				await test.release()
				start()
				expect(await sent).toBeInstanceOf(Uint8Array)
				expect(test.saved).not.toContain('session')
				if (login === 'another login' || when === 'at once') {
					const id = `${group}::1111111_1::0`
					expect(Object.keys(await keys.get('sender-key', [id]))).toEqual([id])
				}

				await test.redeliver()
				expect(test.visible).toEqual(['text'])
			} finally {
				start()
				await test.teardown()
				other.repository.close?.()
			}
		})
	})

	it.each(['direct', 'group'] as const)('can be decrypted later with the same options (%s)', async kind => {
		type Request = Parameters<SignalRepositoryWithLIDStore['decryptMessage']>[0] &
			Parameters<SignalRepositoryWithLIDStore['decryptGroupMessage']>[0]
		const method = kind === 'direct' ? 'decryptMessage' : 'decryptGroupMessage'
		let request: Request | undefined
		const test = await prepare(kind, {
			makeSignalRepository: (...args: Parameters<typeof makeLibSignalRepository>) => {
				const repository = makeLibSignalRepository(...args)
				const decrypt = (options: Request) => {
					request = options
					return repository[method](options)
				}

				return { ...repository, [method]: decrypt }
			}
		})
		try {
			void test.receive()
			await until(() => !!request)
			await sleep(20)
			test.store.isBroken = true
			await test.release()
			expect(test.errors).toContain('failed to decrypt message')
			test.store.isBroken = false
			await test.first.sock.end(undefined)
			expect((await test.bob.repository[method](request!)).length).toBeGreaterThan(0)
		} finally {
			await test.teardown()
		}
	})

	it('is finished before the close when its first part was used', async () => {
		const test = await prepare('both')
		try {
			void test.receive()
			await sleep(20)
			expect(test.saved).toContain('session')
			const closing = await pastDeadline(async () => ({ end: test.first.sock.end(undefined) }))
			await test.release()
			await closing.end
			expect(test.saved.filter(type => type === 'sender-key').length).toBeGreaterThan(0)
			expect(test.visible).toEqual(['text'])
			const next = await test.redeliver()
			expect(test.visible).toEqual(['text'])
			expect(test.replies(next)).toEqual(['ack text 487'])
		} finally {
			await test.teardown()
		}
	})

	it.each([
		['end', 'direct'],
		['destroy', 'direct'],
		['end', 'group'],
		['destroy', 'group']
	] as const)('reaches the app when its keys are saved after the 2 seconds (%s, %s)', async (close, kind) => {
		const test = await prepare(kind)
		const save = await pauseSave(test)
		let isClosed = false
		try {
			test.first.sock.registerConnectionEndHandler(() => test.first.sock.end(undefined))
			const closing = await pastDeadline(async () => ({
				end: test.first.sock[close](undefined).then(() => (isClosed = true))
			}))
			expect(isClosed).toBe(false)
			expect(test.first.seen).toEqual([])
			save()
			await closing.end
			expect(isClosed).toBe(true)
			expect(test.first.seen).toEqual(['MSG', 'close'])
			expect(test.replies(test.first)).toEqual([])
			expect(test.visible).toEqual(['text'])

			await test.redeliver()
			expect(test.visible).toEqual(['text'])
		} finally {
			save()
			await test.teardown()
		}
	})

	it.each([
		['end', 30],
		['destroy', 30],
		['end', undefined],
		['destroy', undefined]
	] as const)(
		'does not hang if a handler of a disconnect waits for a second %s (saved after %p s)',
		async (close, savedAt) => {
			const test = await prepare('direct')
			const save = await pauseSave(test)
			const { sock } = test.first
			let first: Promise<void> | undefined
			let seconds = 0
			let handledAt: number | undefined
			let closedAt: number | undefined
			sock.registerConnectionEndHandler(async () => {
				first ??= sock[close](undefined).then(() => void (closedAt = seconds))
				await sock[close](undefined)
				handledAt = seconds
			})
			try {
				jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] })
				const disconnect = sock.disconnect()
				for (; seconds < 70 && closedAt === undefined; seconds++) {
					await turn()
					if (seconds === savedAt) save()
					await turn()
					jest.advanceTimersByTime(1_000)
					await turn()
				}

				// the handler starts after the 2 seconds of the disconnect, and a minute is counted from there
				expect(handledAt).toBe(savedAt ?? 61)
				expect(closedAt).toBe(savedAt ?? 61)
				await Promise.all([disconnect, first])
				expect(sock.status).toBe('destroyed')
				expect(test.first.seen).toEqual(savedAt ? ['MSG', 'close'] : ['close'])
			} finally {
				jest.useRealTimers()
				save()
				await test.teardown()
			}
		}
	)

	it.each([
		['end', 30],
		['destroy', 30],
		['end', undefined],
		['destroy', undefined]
	] as const)(
		'does not hang if a handler of a disconnect directly awaits %s (saved after %p s)',
		async (close, savedAt) => {
			const test = await prepare('direct')
			const save = await pauseSave(test)
			const { sock } = test.first
			let seconds = 0
			let handledAt: number | undefined
			let done = false
			sock.registerConnectionEndHandler(async () => {
				await sock[close](undefined)
				handledAt = seconds
			})
			try {
				jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] })
				const disconnect = sock.disconnect().then(() => void (done = true))
				for (; seconds < 70 && !done; seconds++) {
					await turn()
					if (seconds === savedAt) save()
					await turn()
					jest.advanceTimersByTime(1_000)
					await turn()
				}

				expect(handledAt).toBe(savedAt ?? 61)
				await disconnect
				expect(sock.status).toBe('destroyed')
				expect(test.first.seen).toEqual(savedAt ? ['MSG', 'close'] : ['close'])
			} finally {
				jest.useRealTimers()
				save()
				await test.teardown()
			}
		}
	)

	it('does not hang if a handler of a disconnect waits for a second end while events are held', async () => {
		const test = await prepare('direct')
		const { sock } = test.first
		try {
			await test.release()
			sock.ev.buffer()
			sock.ev.emit('chats.update', [{ id: aliceJid }])
			let first: Promise<void> | undefined
			sock.registerConnectionEndHandler(async () => {
				first ??= sock.end(undefined)
				await sock.end(undefined)
			})
			await sock.disconnect()
			await first
			expect(sock.status).toBe('destroyed')
		} finally {
			await test.teardown()
		}
	})

	it('lets a replacement socket read the same session only after delivery', async () => {
		const test = await prepare('direct')
		const save = await pauseSave(test)
		try {
			const closing = await pastDeadline(async () => ({ end: test.first.sock.end(undefined) }))
			const next = await test.startReplacement()
			expect(next.ws.attempts).toBe(0)
			const opening = next.sock.waitForSocketOpen()
			save()
			await closing.end
			await opening
			await until(() => next.ws.frames >= 2)
			await test.redeliver()
			expect(test.first.seen).toEqual(['MSG', 'close'])
			expect(test.visible).toEqual(['text'])
			expect(test.replies(next)).toEqual(['ack text 487'])
			expect(test.saved.filter(type => type === 'session')).toHaveLength(1)
			expect(test.saved.filter(type => type === 'pre-key')).toHaveLength(1)
		} finally {
			save()
			await test.teardown()
		}
	})

	it('waits for a save already underway when the replacement is made before end()', async () => {
		const test = await prepare('direct')
		const save = await pauseSave(test)
		try {
			const next = await test.startReplacement()
			const opening = next.sock.waitForSocketOpen()
			const closing = test.first.sock.end(undefined)
			expect(next.ws.attempts).toBe(0)
			save()
			await closing
			await opening
			await until(() => next.ws.frames >= 2)
			await test.redeliver()
			expect(test.first.seen).toEqual(['MSG', 'close'])
			expect(test.visible).toEqual(['text'])
			expect(test.replies(next)).toEqual(['ack text 487'])
		} finally {
			save()
			await test.teardown()
		}
	})

	it.each([
		[1_500, 2_000, 56_499],
		[59_000, 999, 0]
	])('includes %i ms of transport shutdown in the wait for saved keys', async (transport, grace, remainder) => {
		const test = await prepare('direct')
		const save = await pauseSave(test)
		try {
			jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] })
			test.first.ws.close = async () => {
				test.first.ws.open = false
				await sleep(transport)
			}

			const closing = test.first.sock.end(undefined)
			await turn()
			for (const ms of [transport, grace, remainder]) {
				jest.advanceTimersByTime(ms)
				await turn()
			}

			expect(test.first.seen).toEqual([])
			jest.advanceTimersByTime(1)
			await turn()
			expect(test.first.seen).toEqual(['close'])
			await closing
		} finally {
			jest.useRealTimers()
			save()
			await test.teardown()
		}
	})

	it('finishes destroying the socket even when a close listener throws', async () => {
		const test = await prepare('direct')
		const save = await pauseSave(test)
		const released = jest.fn<() => void>()
		test.first.sock.registerSocketEndHandler(released)
		test.first.sock.ev.on('connection.update', ({ connection }) => {
			if (connection === 'close') throw new Error('listener failed')
		})
		try {
			const closing = test.first.sock.destroy()
			save()
			await closing
			expect(test.first.seen).toEqual(['MSG', 'close'])
			expect(test.first.sock.status).toBe('destroyed')
			expect(released).toHaveBeenCalledTimes(1)
		} finally {
			save()
			await test.teardown()
		}
	})

	it('does not start a queued connect after destruction during disconnect', async () => {
		const test = await prepare('direct', { autoConnect: false })
		const save = await pauseSave(test)
		try {
			const disconnect = test.first.sock.disconnect()
			const connect = test.first.sock.connect().catch(() => {})
			const destroy = test.first.sock.destroy()
			save()
			await Promise.all([disconnect, destroy, connect])
			expect(test.first.ws.attempts).toBe(1)
			expect(test.first.ws.open).toBe(false)
			expect(test.first.sock.status).toBe('destroyed')
		} finally {
			save()
			await test.teardown()
		}
	})

	it('cancels a waiting replacement without opening it or blocking later sockets', async () => {
		const test = await prepare('direct')
		const save = await pauseSave(test)
		try {
			const closing = test.first.sock.end(undefined)
			const next = await test.startReplacement()
			const opening = next.sock.waitForSocketOpen().catch((err: unknown) => err)
			await next.sock.destroy()
			expect(await opening).toMatchObject({ output: { statusCode: 428 } })
			save()
			await closing
			await turn()
			expect(next.ws.attempts).toBe(0)
			expect(next.sock.status).toBe('destroyed')
			expect(test.first.seen).toEqual(['MSG', 'close'])
		} finally {
			save()
			await test.teardown()
		}
	})

	it('delivers once if a listener calls end again and another throws', async () => {
		const test = await prepare('direct')
		const save = await pauseSave(test)
		const { sock } = test.first
		let second: Promise<void> | undefined
		let replacement: ReturnType<typeof makeWASocket> | undefined
		sock.ev.on('messages.upsert', () => {
			second = sock.end(undefined)
			throw new Error('listener failed')
		})
		sock.ev.on('connection.update', ({ connection }) => {
			if (connection === 'close') replacement = makeWASocket({ auth: sock.authState, logger })
		})
		try {
			const closing = sock.end(undefined)
			save()
			await closing
			expect(second).toBeDefined()
			await second
			expect(test.first.seen).toEqual(['MSG', 'close'])
			expect(replacement?.status).toBe('connecting')
			expect((replacement?.ws as unknown as FakeSocketClient).attempts).toBe(1)
		} finally {
			save()
			await replacement?.end(undefined)
			await test.teardown()
		}
	})

	it('keeps buffered deliveries ahead of a replacement while the transport closes', async () => {
		const test = await prepare('direct')
		let finish!: () => void
		try {
			await test.release()
			test.first.sock.ev.buffer()
			test.first.sock.ev.emit('messages.upsert', {
				messages: [{ key: { remoteJid: aliceJid, fromMe: false, id: 'MSG' } }],
				type: 'append'
			})
			expect(test.first.seen).toEqual([])
			test.first.ws.close = () => {
				test.first.ws.open = false
				return new Promise<void>(resolve => (finish = resolve))
			}

			const closing = test.first.sock.end(undefined)
			const next = await test.startReplacement()
			expect(next.ws.attempts).toBe(0)
			finish()
			await closing
			expect(test.first.seen).toEqual(['MSG', 'close'])
			expect(next.ws.attempts).toBe(1)
		} finally {
			finish?.()
			await test.teardown()
		}
	})

	it('does not wait for the download of a history chunk after reading its notification', async () => {
		const test = await prepare('direct')
		const download = jest.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise(() => {}))
		try {
			await test.release()
			// Only a linked device of our own can send a history notification.
			test.first.sock.authState.creds.me!.lid = aliceJid
			const data = encodeWAMessage({
				protocolMessage: {
					type: proto.Message.ProtocolMessage.Type.HISTORY_SYNC_NOTIFICATION,
					historySyncNotification: {
						syncType: proto.HistorySync.HistorySyncType.RECENT,
						directPath: '/history',
						mediaKey: Buffer.alloc(32, 1)
					}
				}
			})
			const { type, ciphertext } = await test.alice.repository.encryptMessage({ jid: bobJid, data })
			const node = test.node({ recipient: aliceJid })
			node.content = [{ tag: 'enc', attrs: { type, v: '2' }, content: ciphertext }]
			test.first.ws.emit('CB:message', node)
			await until(() => download.mock.calls.length > 0)
			const closing = await pastDeadline(async () => ({ end: test.first.sock.end(undefined) }))
			expect(test.first.seen).toEqual(['MSG', 'close'])
			await closing.end
		} finally {
			download.mockRestore()
			await test.teardown()
		}
	})

	it.each([0, -3_600_000])(
		'reports close at the deadline when saving keys takes longer (clock moved %i ms)',
		async moved => {
			const test = await prepare('direct')
			const save = await pauseSave(test)
			try {
				jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] })
				let isClosed = false
				const closing = test.first.sock.end(undefined).then(() => (isClosed = true))
				await turn()
				jest.setSystemTime(Date.now() + moved)
				for (let i = 0; i < 60 && !isClosed; i++) {
					jest.advanceTimersByTime(1_000)
					await turn()
				}

				expect(isClosed).toBe(true)
				expect(test.first.seen).toEqual(['close'])
				expect(test.first.warnings.some(([, message]) => String(message).includes('still being saved'))).toBe(true)
				await closing
			} finally {
				jest.useRealTimers()
				save()
				await test.teardown()
			}
		}
	)

	it('is read as before after a logout', async () => {
		const test = await prepare('direct')
		try {
			void test.receive()
			await sleep(20)
			await pastDeadline(() => test.first.sock.end(loggedOut))
			await test.release()
			expect(test.saved).toContain('session')
		} finally {
			await test.teardown()
		}
	})

	it('reaches the app within the 2 seconds of the close', async () => {
		const test = await prepare('direct')
		try {
			void test.receive()
			await sleep(20)
			const closing = test.first.sock.end(undefined)
			await sleep(50)
			await test.release()
			await closing
			expect(test.visible).toEqual(['text'])
		} finally {
			await test.teardown()
		}
	})

	it('still encrypts and saves received sender keys', async () => {
		const test = await prepare('direct')
		try {
			await test.first.sock.end(undefined)
			await test.release()
			const { signalRepository } = test.first.sock
			const { senderKeyDistributionMessage } = await signalRepository.encryptGroupMessage({
				group,
				meId: bobJid,
				data: new Uint8Array([1])
			})
			await signalRepository.processSenderKeyDistributionMessage({
				authorJid: aliceJid,
				item: { groupId: group, axolotlSenderKeyDistributionMessage: senderKeyDistributionMessage }
			})
			await signalRepository.decryptMessage({
				jid: aliceJid,
				type: 'pkmsg',
				ciphertext: (test.node().content as BinaryNode[])[0]!.content as Uint8Array
			})
			expect(test.saved).toEqual(expect.arrayContaining(['sender-key', 'session']))
		} finally {
			await test.teardown()
		}
	})
})

describe('a socket that stays for the next connection', () => {
	it.each([{}, { offline: '1' }])('finishes a message of the last connection (%j)', async attrs => {
		const test = await prepare('direct', { autoConnect: false })
		try {
			void test.receive(attrs)
			await sleep(20)
			await pastDeadline(() => test.first.sock.disconnect())
			test.first.sock.connect().catch(() => {})
			await until(() => test.first.ws.frames >= 2)
			await test.release()
			test.first.sock.ev.flush()
			expect(test.visible).toEqual(['text'])
		} finally {
			await test.teardown()
		}
	})

	it.each([
		{ attrs: {}, reason: undefined, isLeft: true },
		{ attrs: { offline: '1' }, reason: undefined, isLeft: true },
		{ attrs: {}, reason: loggedOut, isLeft: false },
		{ attrs: { offline: '1' }, reason: loggedOut, isLeft: false }
	])('goes by the connection of the message when it is destroyed later (%j)', async ({ attrs, reason, isLeft }) => {
		const test = await prepare('direct', { autoConnect: false })
		try {
			void test.receive(attrs)
			await sleep(20)
			await pastDeadline(() => test.first.sock.disconnect(reason))
			test.first.sock.connect().catch(() => {})
			await until(() => test.first.ws.frames >= 2)
			await test.first.sock.destroy()
			await test.release()
			expect(test.saved.includes('session')).toBe(!isLeft)
			expect(test.replies(test.first)).toEqual([])
		} finally {
			await test.teardown()
		}
	})
})
