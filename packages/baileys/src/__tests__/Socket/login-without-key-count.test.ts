import { jest } from '@jest/globals'
import { createHash } from 'crypto'
import { proto } from 'protococktail'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { AuthenticationCreds, KeyPair, ReconnectContext, SignalDataSet, SignalKeyStore } from '../../Types'
import type { BinaryNode } from '../../WABinary'

/** Connects to `server`, which decides what each login gets */
class FakeSocketClient extends AbstractSocketClient {
	open = false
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
		setImmediate(() => this.emit('open'))
	}
	async close() {
		if (!this.open) return
		this.open = false
		this.emit('close')
	}
	send(data: Uint8Array | string, cb?: (err?: Error) => void) {
		this.onSend(typeof data === 'string' ? Buffer.from(data) : data)
		cb?.()
		return true
	}
}

/** what arrives in one piece of data; it is read in one go */
let arriving: BinaryNode[] = []

jest.unstable_mockModule('../../Utils/noise-handler', () => ({
	verifyNoiseCertificateChain: () => {},
	makeNoiseHandler: () => ({
		encodeFrame: (data: Uint8Array) => data,
		encrypt: (data: Uint8Array) => data,
		processHandshake: () => new Uint8Array(),
		finishInit: async () => {},
		decodeFrame: async (_: Uint8Array, onFrame: (frame: BinaryNode) => void) => {
			for (const frame of arriving.splice(0)) onFrame(frame)
		}
	})
}))
jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

/** the keys of one upload: 812 in real life */
const BATCH = 20
const defaults = { ...(await import('../../Defaults')) }
jest.unstable_mockModule('../../Defaults', () => ({ ...defaults, INITIAL_PREKEY_COUNT: BATCH }))

const { default: makeWASocket } = await import('../../Socket')
const { initAuthCreds } = await import('../../Utils/auth-utils')
const { encodeBigEndian } = await import('../../Utils/generics')
const { xmppSignedPreKey } = await import('../../Utils/signal')
const { decodeBinaryNode, getAllBinaryNodeChildren, getBinaryNodeChild, getBinaryNodeChildren, S_WHATSAPP_NET } =
	await import('../../WABinary')

const pause = (ms = 5) => new Promise(resolve => setTimeout(resolve, ms))
const waitFor = async (condition: () => boolean) => {
	for (const deadline = Date.now() + 4_000; !condition(); await pause(2)) {
		if (Date.now() > deadline) throw new Error('waited too long')
	}
}

const readId = (node: BinaryNode) => Buffer.from(node.content as Uint8Array).readUIntBE(0, 3)

/** the server's side of one account: what it holds outlasts connections and processes */
const makeServer = () => ({
	/** the public one-time keys by ID, or `undefined` if it doesn't know the device */
	keys: new Map<number, Uint8Array>() as Map<number, Uint8Array> | undefined,
	/** sent right after `success`, or after `active` if the login is passive */
	backlog: [] as BinaryNode[],
	/** requests that get no answer */
	silent: new Set<string>(),
	/** requests that are refused, with the code */
	fails: new Map<string, string>(),
	/** 32 for a server that also covers post-quantum keys */
	hashLength: 20,
	/** drops the connection right after `success` */
	drops: false,
	/** how long it takes to answer a request, in ms */
	delay: 0
})

type Disk = Map<string, KeyPair>

const teardowns: (() => Promise<void>)[] = []
afterEach(async () => {
	await Promise.all(teardowns.splice(0).map(end => end()))
	jest.restoreAllMocks()
})

/** A process that uses the account. `creds` are its own copy, as if it had read them from the disk. */
const start = (
	server: ReturnType<typeof makeServer>,
	stored: AuthenticationCreds,
	disk: Disk,
	config: Partial<Parameters<typeof makeWASocket>[0]> = {},
	/** adds the listeners of the app */
	listen: (sock: ReturnType<typeof makeWASocket>) => void = sock => sock.ev.on('messages.upsert', () => {})
) => {
	const creds = { ...stored }
	const keys = {
		get: async (type: string, ids: string[]) =>
			Object.fromEntries(ids.flatMap(id => (type === 'pre-key' && disk.has(id) ? [[id, disk.get(id)]] : []))),
		set: async (data: SignalDataSet) => {
			for (const [id, key] of Object.entries(data['pre-key'] ?? {})) {
				if (key) disk.set(id, key)
				else disk.delete(id)
			}
		}
	} as unknown as SignalKeyStore
	const sock = makeWASocket({
		...defaults.DEFAULT_CONNECTION_CONFIG,
		auth: { creds, keys },
		markOnlineOnConnect: false,
		fireInitQueries: false,
		defaultQueryTimeoutMs: 2_000,
		transactionOpts: { maxCommitRetries: 1, delayBetweenTriesMs: 1 },
		...config
	})
	listen(sock)
	const ws = sock.ws as unknown as FakeSocketClient
	/** what the server got and what the app saw, in order */
	const log: string[] = []
	/** whether each login was passive */
	const logins: boolean[] = []
	const deliver = (...nodes: BinaryNode[]) => {
		if (!ws.open) return
		arriving = nodes
		ws.emit('message', Buffer.alloc(1))
	}

	const digest = () => {
		const ids = [...server.keys!.keys()]
		const hash = createHash('sha1')
			.update(creds.signedIdentityKey.public)
			.update(creds.signedPreKey.keyPair.public)
			.update(creds.signedPreKey.signature)
		for (const id of ids) hash.update(server.keys!.get(id)!)
		const list = ids.map(id => ({ tag: 'id', attrs: {}, content: encodeBigEndian(id, 3) }))
		return {
			tag: 'digest',
			attrs: {},
			content: [
				{ tag: 'registration', attrs: {}, content: encodeBigEndian(creds.registrationId) },
				{ tag: 'type', attrs: {}, content: Buffer.from([5]) },
				{ tag: 'identity', attrs: {}, content: creds.signedIdentityKey.public },
				xmppSignedPreKey(creds.signedPreKey),
				{ tag: 'list', attrs: {}, content: list },
				{ tag: 'hash', attrs: {}, content: Buffer.concat([hash.digest()], server.hashLength) }
			]
		}
	}

	const onNode = (node: BinaryNode) => {
		const request = node.tag === 'iq' ? (getAllBinaryNodeChildren(node)[0]?.tag ?? '') : ''
		if (!request) return
		log.push(request)
		if (server.silent.has(request)) return
		const answer = (type: string, ...content: BinaryNode[]) =>
			deliver({ tag: 'iq', attrs: { id: node.attrs.id!, type, from: S_WHATSAPP_NET }, content })
		const refuse = (code: string) => answer('error', { tag: 'error', attrs: { code, text: 'no' } })
		const code = server.fails.get(request)
		if (code) return refuse(code)
		if (request === 'registration') {
			server.keys ??= new Map()
			for (const key of getBinaryNodeChildren(getBinaryNodeChild(node, 'list'), 'key')) {
				server.keys.set(readId(getBinaryNodeChild(key, 'id')!), getBinaryNodeChild(key, 'value')!.content as Uint8Array)
			}

			answer('result')
		} else if (request === 'count') {
			answer('result', { tag: 'count', attrs: { value: String(server.keys?.size ?? 0) } })
		} else if (request === 'digest') {
			if (server.keys) answer('result', digest())
			else refuse('404')
		} else if (request === 'media_conn') {
			answer('result', { tag: 'media_conn', attrs: { auth: 'a', ttl: '3600' } })
		} else {
			answer('result')
			if (request === 'active') deliver(...server.backlog)
		}
	}

	const onLogin = ({ passive, devicePairingData }: proto.IClientPayload) => {
		logins.push(!!passive)
		if (devicePairingData) return
		const success = { tag: 'success', attrs: { t: '1700000000', lid: '200000000000001:1@lid' } }
		// in one piece, as they can arrive like that
		deliver(success, ...(passive ? [] : server.backlog))
		if (server.drops) void ws.close()
	}

	let handshake = 0
	ws.prependListener('open', () => (handshake = 0))
	ws.onSend = data => {
		// the answers come later, but in order
		if (++handshake === 1) {
			setImmediate(() => ws.emit('frame', proto.HandshakeMessage.encode({ serverHello: {} }).finish()))
		} else if (handshake === 2) {
			const { payload } = proto.HandshakeMessage.decode(data).clientFinish!
			setTimeout(() => onLogin(proto.ClientPayload.decode(payload!)), 2)
		} else {
			void decodeBinaryNode(Buffer.from(data)).then(node => setTimeout(onNode, server.delay, node))
		}
	}

	sock.ev.on('connection.update', ({ connection }) => {
		if (connection === 'open') log.push('open')
	})
	const stop = async () => sock.end(undefined)
	teardowns.push(stop)
	return { sock, ws, creds, log, logins, deliver, stop, isOpen: () => log.includes('open') }
}

/** credentials that were paired, and never logged in since */
const newCreds = () => {
	const creds = initAuthCreds()
	creds.me = { id: '1234567890:1@s.whatsapp.net', name: 'Test User' }
	return creds
}

/** an account that has logged in and uploaded its keys */
const usedAccount = async () => {
	const server = makeServer()
	const disk: Disk = new Map()
	const first = start(server, newCreds(), disk)
	await waitFor(() => first.isOpen() && first.log.includes('digest'))
	await pause(20)
	await first.stop()
	return { server, disk, creds: first.creds, first }
}

/** starts it, and waits until everything that follows the login has settled */
const login = async (...args: Parameters<typeof start>) => {
	const process = start(...args)
	await waitFor(process.isOpen)
	await pause(40)
	return process
}

const keyRequests = (log: string[]) => log.filter(entry => ['count', 'registration', 'active'].includes(entry))

describe('a login after the server confirmed the keys', () => {
	it('is not passive, and opens without a request in between', async () => {
		const { server, disk, creds, first } = await usedAccount()
		expect(first.logins).toEqual([true])
		expect(keyRequests(first.log)).toEqual(['count', 'registration', 'active'])
		expect(creds.pendingPreKeyUpload).toBe(false)

		server.silent = new Set(['count', 'active', 'media_conn', 'digest'])
		const next = await login(server, creds, disk)

		expect(next.logins).toEqual([false])
		expect(keyRequests(next.log)).toEqual([])
	})

	it('asks once if the credentials come from a release that did not store it', async () => {
		const { server, disk, creds } = await usedAccount()
		delete creds.pendingPreKeyUpload

		const asking = await login(server, creds, disk)
		expect(asking.logins).toEqual([true])
		expect(keyRequests(asking.log)).toEqual(['count', 'active'])
		await asking.stop()

		const next = await login(server, asking.creds, disk)
		expect(next.logins).toEqual([false])
		expect(keyRequests(next.log)).toEqual([])
	})

	it('does not ask again after an earlier release made keys that were not confirmed, if the server has enough', async () => {
		const { server, disk, creds } = await usedAccount()
		creds.nextPreKeyId += 5
		disk.set(String(creds.nextPreKeyId - 1), creds.noiseKey)

		const asking = await login(server, creds, disk)
		expect(keyRequests(asking.log)).toEqual(['count', 'active'])
		await asking.stop()

		const next = await login(server, asking.creds, disk)
		expect(keyRequests(next.log)).toEqual([])
	})

	it('sends `open` before the messages that arrive together with the login', async () => {
		const { server, disk, creds } = await usedAccount()
		const notification = { from: S_WHATSAPP_NET, id: 'N1', type: 'server_sync', offline: '0', t: '1700000000' }
		server.backlog = [
			{ tag: 'notification', attrs: notification, content: [] },
			{ tag: 'ib', attrs: {}, content: [{ tag: 'offline', attrs: { count: '1' } }] }
		]
		const next = start(server, creds, disk)
		next.sock.ws.on('CB:notification', () => next.log.push('notification'))
		next.sock.ev.on('connection.update', ({ receivedPendingNotifications }) => {
			if (receivedPendingNotifications) next.log.push('caught up')
		})
		await waitFor(() => next.log.includes('caught up'))

		expect(next.log.filter(entry => ['open', 'notification', 'caught up'].includes(entry))).toEqual([
			'open',
			'notification',
			'caught up'
		])
		expect(next.creds.me?.lid).toBe('200000000000001:1@lid')
	})
})

describe('a login that has something to do first', () => {
	it.each([
		['a request for keys was not fulfilled', { pendingPreKeyUpload: {} }],
		['an older release made keys and was interrupted', { nextPreKeyId: 1 + 2 * BATCH }]
	])('is passive if %s, and uploads them', async (_, change) => {
		const { server, disk, creds } = await usedAccount()
		for (let id = 1; id <= BATCH - 8; id++) server.keys!.delete(id)
		Object.assign(creds, change)

		const next = await login(server, creds, disk)

		expect(next.logins).toEqual([true])
		expect(keyRequests(next.log)).toEqual(['count', 'registration', 'active'])
		expect(next.creds).toMatchObject({
			pendingPreKeyUpload: false,
			firstUnuploadedPreKeyId: next.creds.nextPreKeyId
		})
	})

	it('stays passive after a lost confirmation, although the server has the keys', async () => {
		const { server, disk, creds } = await usedAccount()
		creds.pendingPreKeyUpload = { since: 1, sentAt: 1 }

		const next = await login(server, creds, disk)

		expect(keyRequests(next.log)).toEqual(['count', 'active'])
		expect(next.creds.pendingPreKeyUpload).toEqual({ since: 1, sentAt: 1 })
	})

	it('is passive after a repair that did not arrive', async () => {
		const { server, disk, creds } = await usedAccount()
		disk.clear()
		server.silent.add('registration')
		const broken = await login(server, creds, disk)
		expect(broken.logins).toEqual([false])
		await waitFor(() => broken.log.includes('registration'))
		await broken.stop()

		server.silent.clear()
		const next = await login(server, broken.creds, disk)
		expect(next.logins).toEqual([true])
	})

	it('forgets that the server had keys when the credentials pair a new device', async () => {
		const { server, disk, creds } = await usedAccount()
		delete creds.me

		const pairing = start(server, creds, disk)
		await waitFor(() => pairing.logins.length > 0)

		expect(pairing.creds.pendingPreKeyUpload).toEqual({})
	})
})

describe('a login before the app listens for messages', () => {
	const post = (id: string) => ({
		tag: 'message',
		attrs: {
			from: '120363000000000001@newsletter',
			id,
			t: '1700000000',
			type: 'text',
			server_id: `10${id}`,
			offline: '0'
		},
		content: [{ tag: 'plaintext', attrs: {}, content: proto.Message.encode({ conversation: id }).finish() }]
	})
	const backlog = [post('1'), post('2'), { tag: 'ib', attrs: {}, content: [{ tag: 'offline', attrs: { count: '2' } }] }]
	type Sock = ReturnType<typeof start>['sock']
	const later: [string, (sock: Sock, add: () => void) => void][] = [
		['while the login runs', (_, add) => setTimeout(add, 50)],
		[
			'in the turn after `open`',
			(sock, add) => sock.ev.on('connection.update', ({ connection }) => connection === 'open' && setImmediate(add))
		],
		['after `connect()`', (sock, add) => void sock.connect().then(add)]
	]

	it.each(later)('is passive, so a listener added %s misses nothing', async (when, addLater) => {
		const { server, disk, creds } = await usedAccount()
		server.backlog = backlog
		server.delay = 40
		// the first login after pairing holds the events back until the history is there
		creds.accountSyncCounter = 1
		const got: string[] = []
		const add = (sock: Sock) => () =>
			sock.ev.on('messages.upsert', ({ messages }) => got.push(...messages.map(({ key }) => key.id!)))
		const config = when.includes('connect') ? { autoConnect: false, reconnect: false as const } : {}
		const next = start(server, creds, disk, config, sock => addLater(sock, add(sock)))
		await waitFor(next.isOpen)
		// events can be held back for 100 ms
		await pause(150)

		expect(got).toEqual(['1', '2'])
		expect(next.logins).toEqual([true])
	})

	it('is not passive if the app takes all events with `process()`', async () => {
		const { server, disk, creds } = await usedAccount()
		const next = start(server, creds, disk, {}, sock => sock.ev.process(() => {}))
		await waitFor(next.isOpen)
		expect(next.logins).toEqual([false])
	})
})

describe('the keys on the server, without asking for their number', () => {
	it.each([
		['has no keys', (server: ReturnType<typeof makeServer>) => server.keys!.clear()],
		[
			'has a few keys',
			(server: ReturnType<typeof makeServer>) =>
				[...server.keys!.keys()].slice(5).forEach(id => server.keys!.delete(id))
		],
		['does not know the device', (server: ReturnType<typeof makeServer>) => (server.keys = undefined)]
	])('are uploaded after the login if a copy says they are there and the server %s', async (_, lose) => {
		const { server, disk, creds } = await usedAccount()
		const copy = structuredClone(creds)
		lose(server)

		const restored = await login(server, copy, new Map(disk))

		expect(restored.logins).toEqual([false])
		expect(restored.log.filter(entry => entry === 'registration')).toHaveLength(1)
		expect(server.keys!.size).toBeGreaterThanOrEqual(BATCH)
		await restored.stop()
		const next = await login(server, restored.creds, disk)
		expect(next.logins).toEqual([false])
	})

	it('are replaced if a copy lacks the ones that were uploaded since', async () => {
		const { server, disk, creds } = await usedAccount()
		const oldCreds = structuredClone(creds)
		const oldDisk = new Map(disk)
		const newer = await login(server, creds, disk)
		await newer.sock.uploadPreKeys()
		await newer.stop()

		const restored = await login(server, oldCreds, oldDisk)

		expect(restored.logins).toEqual([false])
		expect(keyRequests(restored.log)).toEqual(['registration'])
	})

	it('stay right if two processes use the account in turn, each with its own copy', async () => {
		const { server, disk, creds } = await usedAccount()
		const other = structuredClone(creds)
		const a = await login(server, creds, disk)
		await a.sock.uploadPreKeys()
		await a.stop()

		const b = await login(server, other, disk)
		await b.sock.uploadPreKeys()
		await b.stop()
		const last = await login(server, a.creds, disk)

		expect([...a.logins, ...b.logins, ...last.logins]).toEqual([false, false, false])
		// the server can use every key it has: each one is stored, with the same public key
		expect(server.keys!.size).toBe(3 * BATCH)
		for (const [id, key] of server.keys!) expect(Buffer.from(disk.get(String(id))!.public)).toEqual(Buffer.from(key))
		expect(keyRequests(last.log)).toEqual([])
	})

	it.each([
		['the comparison fails', { fails: '500' }],
		['the comparison is refused for now', { fails: '429' }],
		['the comparison gets no answer', { silent: true }],
		['the keys were repaired an hour ago and differ again', { repaired: true, foreign: true }],
		['the keys were repaired an hour ago and the device is unknown', { repaired: true, unknown: true }],
		['the hash also covers post-quantum keys', { hashLength: 32 }]
	] as [string, { [what: string]: string | number | boolean }][])(
		'are uploaded after the login if %s',
		async (_, what) => {
			const { server, disk, creds } = await usedAccount()
			server.keys!.clear()
			if (what.fails) server.fails.set('digest', String(what.fails))
			if (what.silent) server.silent.add('digest')
			if (what.hashLength) server.hashLength = Number(what.hashLength)
			if (what.foreign) server.keys!.set(500, creds.signedPreKey.keyPair.public)
			if (what.unknown) server.keys = undefined
			if (what.repaired) creds.lastPreKeyRepairTimestamp = Math.floor(Date.now() / 1000) - 3600

			const next = await login(server, creds, disk, { defaultQueryTimeoutMs: 100 })
			await waitFor(() => next.log.includes('registration'))
			await pause(20)

			expect(next.logins).toEqual([false])
			expect(keyRequests(next.log)).toEqual(['count', 'registration'])
			expect(server.keys!.size).toBeGreaterThanOrEqual(BATCH)
		}
	)

	it('are asked for again by the next login if an upload after `open` fails', async () => {
		const { server, disk, creds } = await usedAccount()
		server.keys!.clear()
		server.fails.set('registration', '500')
		const failing = await login(server, creds, disk)
		await waitFor(() => failing.log.includes('registration'))
		await failing.stop()
		// ten minutes later
		failing.creds.pendingPreKeyUpload = { sentAt: 0 }

		server.fails.clear()
		const next = await login(server, failing.creds, disk)
		expect(next.logins).toEqual([true])
		expect(server.keys!.size).toBe(BATCH)
	})
})

describe('the reconnect delay after a login that is not passive', () => {
	it.each([
		['the server drops it at once', true, false, [1, 2, 3]],
		['the server answered something', false, false, [1, 1, 1]],
		['the server answered something and a listener of the app throws', false, true, [1, 1, 1]]
	])('counts on if %s', async (_, drops, throws, expected) => {
		const { server, disk, creds } = await usedAccount()
		const attempts: number[] = []
		const reconnect = ({ attempt }: ReconnectContext) => {
			attempts.push(attempt)
			return attempts.length < expected.length ? 1 : false
		}

		server.drops = drops
		const next = start(server, creds, disk, { autoConnect: false, reconnect })
		next.sock.ev.on('connection.update', ({ connection }) => {
			if (throws && connection === 'open') throw new Error('from the app')
		})
		void next.sock.connect().catch(() => {})
		for (const [round] of expected.entries()) {
			await waitFor(() => next.log.filter(entry => entry === 'open').length === round + 1)
			if (!drops) {
				await pause(30)
				void next.ws.close()
			}

			await waitFor(() => attempts.length === round + 1)
		}

		expect(attempts).toEqual(expected)
		expect(next.logins).toEqual([false, false, false])
	})
})
