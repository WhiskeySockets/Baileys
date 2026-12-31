import { jest } from '@jest/globals'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { AuthenticationCreds, KeyPair, SignalDataSet, SignalKeyStore } from '../../Types'
import type { BinaryNode } from '../../WABinary'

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

/** the keys of one upload: 812 in real life */
const BATCH = 20
const defaults = { ...(await import('../../Defaults')) }
jest.unstable_mockModule('../../Defaults', () => ({ ...defaults, INITIAL_PREKEY_COUNT: BATCH }))

const { default: makeWASocket } = await import('../../Socket')
const { Curve } = await import('../../Utils/crypto')
const { initAuthCreds } = await import('../../Utils/auth-utils')
const { BufferJSON } = await import('../../Utils/generics')
const { decodeBinaryNode, getAllBinaryNodeChildren, getBinaryNodeChild, getBinaryNodeChildren, S_WHATSAPP_NET } =
	await import('../../WABinary')

const turn = () => new Promise<void>(resolve => setImmediate(resolve))
/** lets everything run that doesn't wait for a timer or a gate */
const settle = async () => {
	for (let i = 0; i < 10; i++) await turn()
}

const waitFor = async (condition: () => boolean) => {
	for (let tries = 0; !condition(); tries++) {
		if (tries > 100) throw new Error('condition did not settle')
		await turn()
	}
}

const gate = () => {
	let release!: () => void
	const wait = new Promise<void>(resolve => (release = resolve))
	return { wait, release }
}

const decodeSentFrame = async (frame: Uint8Array): Promise<BinaryNode> => {
	const introSize = frame.length - 3 === ((frame[0]! << 16) | (frame[1]! << 8) | frame[2]!) ? 0 : 4
	return decodeBinaryNode(Buffer.from(frame.subarray(introSize + 3)))
}

type Disk = Map<string, KeyPair>
const makeStore = (disk: Disk, before: (op: 'get' | 'set') => Promise<void> | void = () => {}) =>
	({
		get: async (type: string, ids: string[]) => {
			if (type === 'pre-key') await before('get')
			return Object.fromEntries(ids.flatMap(id => (type === 'pre-key' && disk.has(id) ? [[id, disk.get(id)]] : [])))
		},
		set: async (data: SignalDataSet) => {
			if (data['pre-key']) await before('set')
			for (const [id, key] of Object.entries(data['pre-key'] ?? {})) {
				if (key) disk.set(id, key)
				else disk.delete(id)
			}
		}
	}) as unknown as SignalKeyStore

/** what the server knows of one account */
const makeServer = () => {
	const server = {
		keys: new Map<string, string>(),
		/** the IDs of each upload */
		uploads: [] as string[][],
		problems: [] as string[]
	}
	servers.push(server)
	return server
}

const servers: { problems: string[] }[] = []
const teardowns: (() => Promise<void>)[] = []
afterEach(async () => {
	await Promise.all(teardowns.splice(0).map(end => end()))
	jest.useRealTimers()
	jest.restoreAllMocks()
	// every key was saved before it was sent, and no ID was used for two keys
	expect(servers.splice(0).flatMap(({ problems }) => problems)).toEqual([])
})

const account = (options: {
	creds?: AuthenticationCreds
	disk?: Disk
	store?: SignalKeyStore
	server?: ReturnType<typeof makeServer>
	count?: () => number | undefined
	queryTimeout?: number
	missingBundle?: boolean
	autoConnect?: boolean
	onUpload?: () => 'confirm' | 'busy' | 'error' | 'no answer'
	onAck?: () => void
	answersActive?: boolean
	transactionOpts?: { maxCommitRetries: number; delayBetweenTriesMs: number }
}) => {
	const creds = options.creds ?? initAuthCreds()
	creds.me = { id: '1234567890:1@s.whatsapp.net', name: 'Test User' }
	const disk = options.disk ?? new Map()
	const server = options.server ?? makeServer()
	const log: string[] = []
	/** answers the requests that got no answer, oldest first */
	const lateAnswers: ((content?: BinaryNode[]) => void)[] = []
	const saves: Partial<AuthenticationCreds>[] = []
	const sock = makeWASocket({
		...defaults.DEFAULT_CONNECTION_CONFIG,
		auth: { creds, keys: options.store ?? makeStore(disk) },
		defaultQueryTimeoutMs: 'queryTimeout' in options ? options.queryTimeout : 60_000,
		markOnlineOnConnect: false,
		autoConnect: options.autoConnect,
		reconnect: options.autoConnect === false ? false : undefined,
		transactionOpts: options.transactionOpts ?? { maxCommitRetries: 2, delayBetweenTriesMs: 5 }
	})
	teardowns.push(async () => sock.end(undefined))
	sock.ev.on('creds.update', update => saves.push(update))
	sock.ev.on('connection.update', ({ connection }) => {
		if (connection === 'open') log.push('open')
	})
	let frames = 0
	;(sock.ws as unknown as FakeSocketClient).onSend = data => {
		// decoding takes a moment, so each frame keeps its place in the log from when it was sent
		const place = `frame ${++frames}`
		log.push(place)
		void (async () => {
			const node = await decodeSentFrame(data)
			if (node.tag !== 'iq') return
			const request = getAllBinaryNodeChildren(node)[0]?.tag ?? ''
			const answer = (content: BinaryNode[] = []) =>
				sock.ws.emit(`TAG:${node.attrs.id}`, {
					tag: 'iq',
					attrs: { id: node.attrs.id!, type: 'result', from: S_WHATSAPP_NET },
					content
				})
			const index = log.indexOf(place)
			if (index >= 0) log[index] = request
			if (request === 'registration') {
				const ids: string[] = []
				server.uploads.push(ids)
				for (const key of getBinaryNodeChildren(getBinaryNodeChild(node, 'list'), 'key')) {
					const id = String(Buffer.from(getBinaryNodeChild(key, 'id')!.content as Uint8Array).readUIntBE(0, 3))
					const value = Buffer.from(getBinaryNodeChild(key, 'value')!.content as Uint8Array).toString('hex')
					ids.push(id)
					const saved = disk.get(id)
					if (!saved) server.problems.push(`${id} was sent but isn't saved`)
					else if (Buffer.from(saved.public).toString('hex') !== value)
						server.problems.push(`${id} was sent with another key than the saved one`)
					const known = server.keys.get(id)
					if (known && known !== value) server.problems.push(`${id} was used for two keys`)
					server.keys.set(id, value)
				}

				const reaction = options.onUpload?.() ?? 'confirm'
				if (reaction === 'no answer') {
					lateAnswers.push(answer)
					return
				}

				const code = reaction === 'busy' ? '503' : '500'
				answer(reaction === 'confirm' ? [] : [{ tag: 'error', attrs: { code, text: 'no' } }])
				options.onAck?.()
			} else if (request === 'count') {
				const count = options.count ? options.count() : 0
				if (count === undefined) lateAnswers.push(answer)
				else answer([{ tag: 'count', attrs: { value: String(count) } }])
			} else if (request === 'media_conn') {
				answer([{ tag: 'media_conn', attrs: { auth: 'a', ttl: '3600' } }])
			} else if (request === 'digest') {
				sock.ws.emit(`TAG:${node.attrs.id}`, {
					tag: 'iq',
					attrs: { id: node.attrs.id!, type: 'error', from: S_WHATSAPP_NET },
					content: [{ tag: 'error', attrs: { code: options.missingBundle ? '404' : '500', text: 'no' } }]
				})
			} else if (request !== 'active' || options.answersActive !== false) answer([])
		})()
	}

	const login = () => {
		if (options.autoConnect === false) void sock.connect().catch(() => {})
		sock.ws.emit('CB:success', { tag: 'success', attrs: {} })
	}

	/** what `requests` were sent, in order, and when the connection opened */
	const steps = (...requests: string[]) => log.filter(entry => requests.includes(entry))

	return { sock, creds, disk, server, log, lateAnswers, saves, login, steps }
}

/**
 * For tests that open many sockets, which can take more than the usual 5 s on a busy machine. A test that ran out of time
 * would go on in the background, and move the fake clock of the next ones.
 */
const LONG_TEST_MS = 60_000

/** how long the uploads that Baileys starts by itself wait after one without a confirmation */
const PAUSE_MS = 10 * 60 * 1000

const idsFrom = (first: number) => Array.from({ length: BATCH }, (_, i) => String(first + i))

const useFakeClock = () => {
	jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
	return async (ms: number) => {
		jest.advanceTimersByTime(ms)
		await settle()
	}
}

describe('pre-key uploads across connections', () => {
	it('lets another account open while a save is blocked, including after a reconnect', async () => {
		const stuck = gate()
		const disk: Disk = new Map()
		const first = account({ disk, store: makeStore(disk, op => (op === 'set' ? stuck.wait : undefined)) })
		const second = account({ autoConnect: false })
		first.login()
		second.login()
		await second.sock.disconnect()
		second.login()
		await waitFor(() => second.log.includes('open'))
		expect(first.log).not.toContain('open')
		expect(second.steps('active')).toHaveLength(1)
		stuck.release()
		await waitFor(() => first.log.includes('open'))
	})

	it.each(['get', 'set'] as const)(
		'ends an upload whose connection closed during a %s, and the next login uploads by itself',
		async slowOperation => {
			const slow = gate()
			let isWaiting = false
			const disk: Disk = new Map()
			const a = account({
				disk,
				autoConnect: false,
				store: makeStore(disk, op => {
					if (op !== slowOperation || isWaiting) return
					isWaiting = true
					return slow.wait
				})
			})
			void a.sock.connect().catch(() => {})
			const old = a.sock.uploadPreKeys().catch((err: unknown) => err)
			await waitFor(() => isWaiting)
			await a.sock.disconnect()

			a.login()
			await settle()
			expect(a.steps('count', 'registration', 'active')).toEqual(['count'])
			slow.release()
			await waitFor(() => a.log.includes('open'))

			// it sent nothing on the new connection
			expect(await old).toMatchObject({ output: { statusCode: 428 } })
			expect(a.steps('registration', 'active')).toEqual(['registration', 'active'])
			expect(a.server.uploads).toEqual([idsFrom(1)])
			expect(a.creds).toMatchObject({ nextPreKeyId: 1 + BATCH, firstUnuploadedPreKeyId: 1 + BATCH })
		}
	)

	it.each(['get', 'set'] as const)('opens after a while if a %s hangs, and uploads once it returns', async hanging => {
		const pass = useFakeClock()
		const blocked = gate()
		let entered = false
		const disk: Disk = new Map()
		const a = account({
			disk,
			autoConnect: false,
			store: makeStore(disk, op => {
				if (op !== hanging) return
				entered = true
				return blocked.wait
			})
		})
		a.login()
		await waitFor(() => entered)
		await a.sock.disconnect()
		a.login()
		await settle()
		await pass(defaults.UPLOAD_TIMEOUT - 1)
		expect(a.log).not.toContain('open')
		await pass(1)
		expect(a.steps('active', 'open', 'registration')).toEqual(['active', 'open'])

		blocked.release()
		await waitFor(() => a.log.includes('registration'))
		await pass(0)

		expect(a.server.uploads).toEqual([idsFrom(1)])
		expect(a.creds.firstUnuploadedPreKeyId).toBe(1 + BATCH)
	})

	it('lets a repair replace an upload that timed out', async () => {
		const pass = useFakeClock()
		const blocked = gate()
		const disk: Disk = new Map()
		const a = account({ disk, missingBundle: true, store: makeStore(disk, () => blocked.wait) })
		a.login()
		await settle()
		await pass(defaults.UPLOAD_TIMEOUT)
		expect(a.steps('open', 'digest')).toEqual(['open', 'digest'])

		blocked.release()
		await waitFor(() => a.server.uploads.length > 0)
		await settle()

		expect(a.server.uploads).toHaveLength(1)
		expect(a.creds.lastPreKeyRepairTimestamp).toBeDefined()
	})

	it('replaces an upload that timed out by the next one, so the keys are sent once', async () => {
		const pass = useFakeClock()
		const a = account({})
		const block = gate()
		const held = a.sock.authState.keys.transaction(() => block.wait, a.creds.me!.id)
		const first = a.sock.uploadPreKeys().catch((err: Error) => err.message)
		await pass(defaults.UPLOAD_TIMEOUT)
		expect(await first).toBe('Pre-key upload timeout')

		const second = a.sock.uploadPreKeys()
		block.release()
		await Promise.all([held, second])
		await pass(0)

		expect(a.server.uploads).toEqual([idsFrom(1)])
		expect(a.creds.nextPreKeyId).toBe(1 + BATCH)
	})

	it('makes no keys while there is no connection, and leaves that to the next login', async () => {
		const a = account({ autoConnect: false, count: () => 8 })
		const slow = gate()
		const held = a.sock.authState.keys.transaction(() => slow.wait, a.creds.me!.id)
		const early = a.sock.uploadPreKeys().catch((err: Error) => err)

		a.login()
		await settle()
		expect(a.log).toContain('count')
		slow.release()
		await held

		expect(await early).toBeInstanceOf(Error)
		await waitFor(() => a.log.includes('open'))
		expect(a.steps('registration', 'active')).toEqual(['registration', 'active'])
		expect(a.server.uploads).toEqual([idsFrom(1)])
		expect(a.creds.nextPreKeyId).toBe(1 + BATCH)
	})

	it('makes no keys after the socket has ended, as another one may use the store by now', async () => {
		const a = account({})
		await a.sock.end(undefined)
		const made = jest.spyOn(Curve, 'generateKeyPair')
		const { nextPreKeyId } = a.creds

		await expect(a.sock.uploadPreKeys()).rejects.toMatchObject({ output: { statusCode: 428 } })

		expect(made).not.toHaveBeenCalled()
		expect(a.creds.nextPreKeyId).toBe(nextPreKeyId)
		expect(a.disk.size).toBe(0)
	})

	it('repeats an unconfirmed upload even when the server now reports eight keys', async () => {
		const pass = useFakeClock()
		const creds = Object.assign(initAuthCreds(), { nextPreKeyId: 813, firstUnuploadedPreKeyId: 813 })
		const disk: Disk = new Map([['812', creds.noiseKey]])
		let reaction: 'confirm' | 'no answer' = 'no answer'
		const a = account({ creds, disk, count: () => 8, autoConnect: false, onUpload: () => reaction })
		a.login()
		await waitFor(() => a.log.includes('open'))
		const low = a.sock.uploadPreKeys().catch(() => {})
		await waitFor(() => a.log.includes('registration'))
		await a.sock.disconnect()
		reaction = 'confirm'
		a.log.length = 0
		await pass(PAUSE_MS)
		a.login()
		await waitFor(() => a.log.includes('open'))
		expect(a.steps('registration', 'active')).toEqual(['registration', 'active'])
		expect(a.creds).toMatchObject({ firstUnuploadedPreKeyId: 813 + 2 * BATCH, pendingPreKeyUpload: false })
		await low
		await a.sock.disconnect()
		a.log.length = 0
		a.login()
		await waitFor(() => a.log.includes('open'))
		expect(a.log).not.toContain('registration')
	})

	it('does not send the keys again if only the confirmation got lost', async () => {
		const pass = useFakeClock()
		let count = 0
		let reaction: 'confirm' | 'no answer' = 'no answer'
		const a = account({ count: () => count, autoConnect: false, onUpload: () => reaction })
		void a.sock.connect().catch(() => {})
		const low = a.sock.uploadPreKeys().catch(() => {})
		await waitFor(() => a.log.includes('registration'))
		await a.sock.disconnect()
		await low
		expect(a.creds.pendingPreKeyUpload).toHaveProperty('sentAt')

		// the server gave two of the keys to others, whose messages arrive after `active`
		count = BATCH - 2
		await pass(PAUSE_MS)
		a.login()
		await waitFor(() => a.log.includes('open'))

		expect(a.server.uploads).toHaveLength(1)

		// a login that finds few keys makes new ones
		await a.sock.disconnect()
		count = 8
		reaction = 'confirm'
		a.login()
		await settle()
		expect(a.server.uploads).toEqual([idsFrom(1), idsFrom(1 + BATCH)])
		expect(a.creds.pendingPreKeyUpload).toBe(false)
	})

	it('repeats a newer upload that failed after the late confirmation of an older one', async () => {
		const pass = useFakeClock()
		const a = account({ autoConnect: false, count: () => 8, onUpload: () => 'no answer' })
		void a.sock.connect().catch(() => {})
		const older = a.sock.uploadPreKeys().catch(() => {})
		await settle()
		await pass(defaults.UPLOAD_TIMEOUT)
		await older
		const newer = a.sock.uploadPreKeys().catch(() => {})
		await settle()

		a.lateAnswers[0]!()
		await settle()
		expect(a.creds.pendingPreKeyUpload).toHaveProperty('sentAt')

		await a.sock.disconnect()
		await newer
		await pass(PAUSE_MS)
		a.login()
		await settle()
		expect(a.server.uploads).toEqual([idsFrom(1), idsFrom(1 + BATCH), idsFrom(1 + 2 * BATCH)])
	})

	it('changes nothing when a login check ends after its connection, as another socket may use the store by now', async () => {
		const read = gate()
		let isReading = false
		const range = { nextPreKeyId: 1 + BATCH, firstUnuploadedPreKeyId: 1, pendingPreKeyUpload: {} }
		const creds = Object.assign(initAuthCreds(), range)
		const disk: Disk = new Map([[String(BATCH), creds.noiseKey]])
		const store = makeStore(disk, () => {
			isReading = true
			return read.wait
		})
		const a = account({ creds, disk, autoConnect: false, count: () => BATCH, store })
		a.login()
		await waitFor(() => isReading)
		await a.sock.disconnect()
		read.release()
		await settle()

		expect(a.saves).toEqual([])
		expect(a.creds).toMatchObject(range)
	})

	it('remembers a request interrupted before allocation even in a new socket', async () => {
		const disk: Disk = new Map()
		const read = gate()
		let reading = false
		const a = account({
			disk,
			store: makeStore(disk, op => {
				if (op === 'get') {
					reading = true
					return read.wait
				}
			})
		})
		const low = a.sock.uploadPreKeys().catch(() => {})
		await waitFor(() => reading)
		await a.sock.end(undefined)
		const next = account({ disk, creds: { ...a.creds }, count: () => 8 })
		next.login()
		await waitFor(() => next.log.includes('open'))
		read.release()
		await low
		await turn()
		expect(next.log).toContain('registration')
		expect(a.creds.nextPreKeyId).toBe(1)
		expect(disk.size).toBe(BATCH)
		for (const [id, key] of next.server.keys) expect(Buffer.from(disk.get(id)!.public).toString('hex')).toBe(key)
	})

	it('saves that keys are sent before it sends them, and that they are confirmed after it', async () => {
		let whenSent: Partial<AuthenticationCreds> = {}
		const a = account({
			onUpload: () => {
				whenSent = { ...a.creds }
				return 'confirm'
			}
		})
		a.login()
		await waitFor(() => a.log.includes('open'))
		const next = 1 + BATCH
		expect(whenSent).toMatchObject({
			nextPreKeyId: next,
			firstUnuploadedPreKeyId: next,
			pendingPreKeyUpload: { sentAt: expect.any(Number) }
		})
		expect(a.creds.pendingPreKeyUpload).toBe(false)
		// the request, the IDs, the upload and its confirmation
		expect(a.saves.filter(update => 'pendingPreKeyUpload' in update || 'nextPreKeyId' in update)).toHaveLength(4)
	})

	it('counts a confirmation that arrives as the connection ends', async () => {
		const a = account({
			autoConnect: false,
			onAck: () => {
				void a.sock.disconnect()
			}
		})
		void a.sock.connect().catch(() => {})
		await a.sock.uploadPreKeys().catch(() => {})
		await turn()
		expect(a.creds).toMatchObject({ firstUnuploadedPreKeyId: 1 + BATCH, pendingPreKeyUpload: false })
	})

	it('sends nothing if the keys cannot be saved, and other IDs on the next login', async () => {
		const disk: Disk = new Map()
		let isBroken = true
		const a = account({
			disk,
			autoConnect: false,
			transactionOpts: { maxCommitRetries: 1, delayBetweenTriesMs: 0 },
			store: makeStore(disk, op => {
				if (op === 'set' && isBroken) throw new Error('disk full')
			})
		})
		a.login()
		await waitFor(() => a.log.includes('active'))
		expect(a.server.uploads).toEqual([])
		await a.sock.disconnect()

		isBroken = false
		a.log.length = 0
		a.login()
		await waitFor(() => a.log.includes('open'))

		expect(a.server.uploads).toEqual([idsFrom(1 + BATCH)])
	})

	it.each([
		['works again after the reconnect', 1, true],
		['works again before the reconnect', 1, false],
		['fails until the old upload gives up', 3, true]
	])('uploads the keys of the new login once if the store %s', async (_, failures, isReconnectFirst) => {
		const pass = useFakeClock()
		const disk: Disk = new Map()
		let saves = 0
		const a = account({
			disk,
			autoConnect: false,
			transactionOpts: { maxCommitRetries: 3, delayBetweenTriesMs: 400 },
			store: makeStore(disk, op => {
				if (op === 'set' && ++saves <= failures) throw new Error('busy')
			})
		})
		a.login()
		await waitFor(() => saves === 1)
		await a.sock.disconnect()
		a.log.length = 0
		if (!isReconnectFirst) await pass(400)

		a.login()
		await settle()
		await pass(400)
		await pass(400)
		await pass(400)

		expect(a.steps('registration', 'active', 'open')).toEqual(['registration', 'active', 'open'])
		expect(a.server.uploads).toHaveLength(1)
	})

	it('keeps the keys for the next try and the next upload if the server is busy', async () => {
		const pass = useFakeClock()
		let reaction: 'busy' | 'confirm' = 'busy'
		const a = account({ onUpload: () => reaction })
		const refused = a.sock.uploadPreKeys().catch((err: Error) => err)
		await settle()
		for (const ms of [1_000, 2_000, 4_000]) await pass(ms)
		expect(await refused).toBeInstanceOf(Error)
		expect(a.creds.pendingPreKeyUpload).toEqual({})

		reaction = 'confirm'
		await a.sock.uploadPreKeys()
		expect(a.server.uploads).toEqual(Array.from({ length: 5 }, () => idsFrom(1)))
		expect(a.creds).toMatchObject({ firstUnuploadedPreKeyId: 1 + BATCH, pendingPreKeyUpload: false })
	})

	it.each(['error', 'no answer'] as const)('uploads new keys later after %s if the connection lasts', async failure => {
		const pass = useFakeClock()
		let reaction: 'confirm' | 'error' | 'no answer' = failure
		const a = account({ onUpload: () => reaction })
		a.login()
		await settle()
		// the time limit of the upload, and the one of its request
		await pass(30_000)
		await pass(30_000)
		expect(a.log).toContain('open')

		await pass(PAUSE_MS - 60_001)
		expect(a.server.uploads).toEqual([idsFrom(1)])
		reaction = 'confirm'
		await pass(1)
		await pass(60_000)
		expect(a.server.uploads).toEqual([idsFrom(1), idsFrom(1 + BATCH)])
		expect(a.creds.pendingPreKeyUpload).toBe(false)

		for (let i = 0; i < 5; i++) await pass(PAUSE_MS)
		expect(a.server.uploads).toHaveLength(2)
	})

	it.each([
		['busy', 1],
		['error', 6]
	] as const)(
		'uploads keys within half an hour after the server had refused them for an hour (%s)',
		async (reaction, batches) => {
			const pass = useFakeClock()
			let isRefusing = true
			const a = account({ autoConnect: false, onUpload: () => (isRefusing ? reaction : 'confirm') })
			const loginEveryFiveMinutes = async (times: number) => {
				for (let i = 0; i < times; i++) {
					a.login()
					await settle()
					for (const ms of [1_000, 2_000, 4_000]) await pass(ms)
					await a.sock.disconnect()
					await pass(293_000)
				}
			}

			await loginEveryFiveMinutes(12)
			expect(a.creds.pendingPreKeyUpload).toBeTruthy()
			expect(a.disk.size).toBeLessThanOrEqual(batches * BATCH)

			isRefusing = false
			await loginEveryFiveMinutes(6)
			expect(a.creds.pendingPreKeyUpload).toBe(false)
		}
	)

	it.each([
		['a login', undefined],
		['a request for a few keys', 5]
	])('makes new keys if the upload of %s got no answer', async (_, requested) => {
		const pass = useFakeClock()
		let reaction: 'confirm' | 'no answer' = 'no answer'
		const a = account({ autoConnect: false, count: () => (reaction === 'confirm' ? 9 : 0), onUpload: () => reaction })
		if (requested) void a.sock.connect().catch(() => {})
		else a.login()
		const upload = requested ? a.sock.uploadPreKeys(requested).catch(() => {}) : undefined
		await waitFor(() => a.log.includes('registration'))
		await a.sock.disconnect()
		await upload
		await pass(PAUSE_MS)

		reaction = 'confirm'
		a.log.length = 0
		a.login()
		await waitFor(() => a.log.includes('open'))

		const sent = requested ?? BATCH
		expect(a.server.uploads).toEqual([idsFrom(1).slice(0, sent), idsFrom(1 + sent)])
		// the first ones stay in the store
		expect([...a.disk.keys()]).toEqual(a.server.uploads.flat())
		expect(a.creds.pendingPreKeyUpload).toBe(false)
	})

	it('makes new keys after an earlier release left an upload unconfirmed', async () => {
		const range = { nextPreKeyId: 1 + BATCH, firstUnuploadedPreKeyId: 1 }
		const creds = Object.assign(initAuthCreds(), range)
		const disk: Disk = new Map(idsFrom(1).map(id => [id, Curve.generateKeyPair()]))
		const a = account({ creds, disk })
		a.login()
		await waitFor(() => a.log.includes('open'))

		expect(a.server.uploads).toEqual([idsFrom(1 + BATCH)])
	})

	it(
		'adds fewer and fewer batches if every upload gets lost, also in new sockets',
		async () => {
			const pass = useFakeClock()
			const server = makeServer()
			const disk: Disk = new Map()
			let creds = initAuthCreds()
			// an hour of connections that break off after ten seconds; at half of the logins, the server doesn't know the device
			for (let i = 0; i < 360; i++) {
				const isUnknown = i % 2 === 1
				const count = () => (isUnknown ? BATCH : 0)
				const a = account({ creds, disk, server, count, missingBundle: isUnknown, onUpload: () => 'no answer' })
				a.login()
				await settle()
				await pass(10_000)
				await a.sock.end(undefined)
				creds = JSON.parse(JSON.stringify(a.creds, BufferJSON.replacer), BufferJSON.reviver)
			}

			// after 0, 10, 20, 30 and 45 minutes
			expect(server.uploads).toHaveLength(5)
			expect(disk.size).toBe(server.uploads.length * BATCH)
		},
		LONG_TEST_MS
	)

	it('adds one batch if connections break off, but the keys arrive', async () => {
		const pass = useFakeClock()
		const server = makeServer()
		const a = account({ server, autoConnect: false, count: () => server.keys.size, onUpload: () => 'no answer' })
		for (let i = 0; i < 20; i++) {
			a.login()
			await settle()
			await pass(10_000)
			await a.sock.disconnect()
		}

		await pass(PAUSE_MS)
		a.login()
		await settle()
		expect(server.uploads).toEqual([idsFrom(1)])
	})

	it('lets a request of the server wait too, and fulfills it later', async () => {
		const pass = useFakeClock()
		const pendingPreKeyUpload = { sentAt: Math.floor(Date.now() / 1000) }
		const a = account({ creds: Object.assign(initAuthCreds(), { pendingPreKeyUpload }), count: () => 8 })
		a.login()
		await settle()
		const attrs = { from: S_WHATSAPP_NET, id: '1', type: 'encrypt' }
		const content = [{ tag: 'count', attrs: { value: '8' } }]
		a.sock.ws.emit('CB:notification', { tag: 'notification', attrs, content })
		await settle()
		// it has asked for the count at the login only
		expect(a.steps('count', 'registration')).toEqual(['count'])

		await pass(PAUSE_MS)
		expect(a.server.uploads).toEqual([idsFrom(1)])
	})

	it.each(['disconnect', 'end'] as const)('does not check the keys later after %s', async close => {
		useFakeClock()
		const pendingPreKeyUpload = { sentAt: Math.floor(Date.now() / 1000) }
		const creds = Object.assign(initAuthCreds(), { pendingPreKeyUpload })
		const a = account({ creds, autoConnect: false })
		const started = jest.spyOn(globalThis, 'setTimeout')
		const stopped = jest.spyOn(globalThis, 'clearTimeout')
		a.login()
		await settle()
		await a.sock[close](undefined)

		// it would also keep the process alive
		const timers = started.mock.results.filter((_, i) => started.mock.calls[i]![1] === PAUSE_MS)
		expect(timers).toHaveLength(1)
		expect(stopped).toHaveBeenCalledWith(timers[0]!.value)
	})

	it.each(['disconnect', 'end', 'destroy'] as const)('starts no later check if the app asks after %s', async close => {
		useFakeClock()
		const pendingPreKeyUpload = { sentAt: Math.floor(Date.now() / 1000) }
		const a = account({ creds: Object.assign(initAuthCreds(), { pendingPreKeyUpload }), autoConnect: false })
		a.login()
		await settle()
		await a.sock[close](undefined)

		const started = jest.spyOn(globalThis, 'setTimeout')
		void a.sock.uploadPreKeysToServerIfRequired()
		await settle()
		expect(started.mock.calls.filter(([, ms]) => ms === PAUSE_MS)).toEqual([])
	})

	it('looks again after the pause, also if the login check itself failed', async () => {
		const pass = useFakeClock()
		const pendingPreKeyUpload = { sentAt: Math.floor(Date.now() / 1000) }
		const creds = Object.assign(initAuthCreds(), { pendingPreKeyUpload })
		let asked = 0
		const a = account({ creds, count: () => (++asked === 1 ? undefined : 0), queryTimeout: 5_000 })
		a.login()
		await settle()
		await pass(5_000)
		await pass(PAUSE_MS - 5_000)
		expect(asked).toBe(2)
		expect(a.server.uploads).toHaveLength(1)
	})

	it('waits only for the rest of the pause after a reconnect', async () => {
		const pass = useFakeClock()
		let reaction: 'confirm' | 'no answer' = 'no answer'
		const a = account({ autoConnect: false, onUpload: () => reaction })
		a.login()
		await settle()
		await a.sock.disconnect()

		reaction = 'confirm'
		await pass(PAUSE_MS - 10_000)
		a.login()
		await settle()
		await pass(9_000)
		expect(a.server.uploads).toHaveLength(1)
		await pass(1_000)
		expect(a.server.uploads).toEqual([idsFrom(1), idsFrom(1 + BATCH)])
	})

	it('has nothing to check later once an upload of the app is confirmed', async () => {
		const pass = useFakeClock()
		const pendingPreKeyUpload = { sentAt: Math.floor(Date.now() / 1000) }
		const a = account({ creds: Object.assign(initAuthCreds(), { pendingPreKeyUpload }) })
		a.login()
		await settle()
		await a.sock.uploadPreKeys()
		a.log.length = 0

		await pass(PAUSE_MS)
		expect(a.steps('count', 'digest', 'registration')).toEqual([])
	})

	it.each(Array.from({ length: 12 }, (_, i) => i + 1))(
		'keeps its rules in any order, with a clock that jumps (%i)',
		async seed => {
			const pass = useFakeClock()
			let state = seed * 7919
			const random = (below: number) => (state = (state * 48271) % 2147483647) % below
			const pick = <T>(...options: T[]) => options[random(options.length)]!
			const reactions: string[] = []
			const server = makeServer()
			const disk: Disk = new Map()
			let creds = initAuthCreds()
			const open = () =>
				account({
					creds,
					disk,
					server,
					autoConnect: false,
					count: () => pick(0, 8, BATCH),
					missingBundle: random(3) === 0,
					onUpload: () => {
						const reaction = pick('confirm', 'busy', 'error', 'no answer', 'no answer')
						reactions.push(reaction)
						return reaction
					}
				})
			let a = open()
			const uploads: Promise<unknown>[] = []
			const lowKeys = { tag: 'count', attrs: { value: '8' } }
			const steps = [
				async () => a.login(),
				async () => a.login(),
				async () => a.sock.disconnect(),
				async () => void uploads.push(a.sock.uploadPreKeys(pick(5, BATCH)).catch(() => {})),
				async () => {
					const attrs = { from: S_WHATSAPP_NET, id: String(random(1_000)), type: 'encrypt' }
					a.sock.ws.emit('CB:notification', { tag: 'notification', attrs, content: [lowKeys] })
				},
				async () => {
					await a.sock.end(undefined)
					creds = JSON.parse(JSON.stringify(a.creds, BufferJSON.replacer), BufferJSON.reviver)
					a = open()
				},
				async () => jest.setSystemTime(Date.now() + pick(-1, 1) * random(5 * 60 * 60 * 1000))
			]
			for (let i = 0; i < 60; i++) {
				await pick(...steps)()
				await settle()
				await pass(pick(0, 1_000, 5_000, 30_000, PAUSE_MS))
				expect(a.creds.firstUnuploadedPreKeyId).toBeLessThanOrEqual(a.creds.nextPreKeyId)
			}

			await a.sock.end(undefined)
			await Promise.all(uploads)
			// only a busy server gets a key a second time
			const seen = new Set<string>()
			server.uploads.forEach((ids, i) => {
				expect(ids.filter(id => seen.has(id))).toEqual([])
				if (reactions[i] !== 'busy') ids.forEach(id => seen.add(id))
			})
			expect(seen.size).toBeGreaterThan(0)
		},
		LONG_TEST_MS
	)

	it('opens at once while an upload waits, and lets the app upload by itself', async () => {
		const pendingPreKeyUpload = { sentAt: Math.floor(Date.now() / 1000) }
		const a = account({ creds: Object.assign(initAuthCreds(), { pendingPreKeyUpload }) })
		a.login()
		await waitFor(() => a.log.includes('open'))
		expect(a.server.uploads).toEqual([])

		await a.sock.uploadPreKeys()
		expect(a.server.uploads).toEqual([idsFrom(1)])
	})

	it('repairs the keys on the server later if an upload got no confirmation just before', async () => {
		const pass = useFakeClock()
		const pendingPreKeyUpload = { sentAt: Math.floor(Date.now() / 1000) }
		const creds = Object.assign(initAuthCreds(), { pendingPreKeyUpload })
		const a = account({ creds, count: () => BATCH, missingBundle: true })
		a.login()
		await settle()
		expect(a.steps('open', 'digest', 'registration')).toEqual(['open', 'digest'])

		await pass(PAUSE_MS)
		await settle()
		expect(a.server.uploads).toHaveLength(1)
		expect(a.creds.lastPreKeyRepairTimestamp).toBeDefined()
	})

	it('sends nothing more once the time limit of an upload has passed', async () => {
		const pass = useFakeClock()
		const a = account({ onUpload: () => 'no answer' })
		const upload = a.sock.uploadPreKeys().catch((err: Error) => err.message)
		await settle()
		await pass(defaults.UPLOAD_TIMEOUT)
		expect(await upload).toBe('Pre-key upload timeout')

		for (let i = 0; i < 10; i++) await pass(30_000)
		expect(a.server.uploads).toHaveLength(1)
	})

	it('leaves an upload without an answer to the next one, also with a short time limit for requests', async () => {
		const pass = useFakeClock()
		const a = account({ queryTimeout: 5_000, onUpload: () => 'no answer' })
		const upload = a.sock.uploadPreKeys().catch((err: Error) => err)
		await settle()
		await pass(5_000)
		expect(await upload).toBeInstanceOf(Error)

		for (let i = 0; i < 10; i++) await pass(1_000)
		expect(a.server.uploads).toHaveLength(1)
	})

	it('does not try again if the time limit passes before the next try', async () => {
		const pass = useFakeClock()
		const a = account({ onUpload: () => 'no answer' })
		const upload = a.sock.uploadPreKeys().catch((err: Error) => err.message)
		await settle()
		await pass(defaults.UPLOAD_TIMEOUT - 500)
		a.lateAnswers[0]!([{ tag: 'error', attrs: { code: '503', text: 'busy' } }])
		await settle()
		await pass(500)
		expect(await upload).toBe('Pre-key upload timeout')

		await pass(60_000)
		expect(a.server.uploads).toHaveLength(1)
	})

	it.each(['logout', 'end', 'destroy'] as const)('changes no credentials for an upload after %s', async close => {
		const a = account({})
		if (close === 'end') await a.sock.end(undefined)
		else await a.sock[close]()
		a.saves.length = 0

		await expect(a.sock.uploadPreKeys()).rejects.toMatchObject({ output: { statusCode: 428 } })

		expect(a.saves).toEqual([])
		expect(a.creds.pendingPreKeyUpload).toBeUndefined()
	})

	it('does not let a repair wait for an upload of the last connection', async () => {
		useFakeClock()
		let reaction: 'busy' | 'confirm' = 'busy'
		const a = account({ autoConnect: false, count: () => BATCH, missingBundle: true, onUpload: () => reaction })
		void a.sock.connect().catch(() => {})
		const old = a.sock.uploadPreKeys().catch(() => {})
		await settle()
		await a.sock.disconnect()
		reaction = 'confirm'
		a.login()
		// the old upload still waits for its next try
		await settle()
		await settle()

		expect(a.server.uploads).toHaveLength(2)
		expect(a.creds.lastPreKeyRepairTimestamp).toBeDefined()
		jest.runOnlyPendingTimers()
		await old
	})

	it('leaves the store alone if the connection closes before the next try', async () => {
		const pass = useFakeClock()
		const a = account({ autoConnect: false, onUpload: () => 'busy' })
		void a.sock.connect().catch(() => {})
		const upload = a.sock.uploadPreKeys().catch((err: Error) => err)
		await settle()
		await a.sock.disconnect()
		a.saves.length = 0
		const transactions = jest.spyOn(a.sock.authState.keys, 'transaction')
		await pass(1_000)

		expect(await upload).toBeInstanceOf(Error)
		expect(transactions).not.toHaveBeenCalled()
		expect(a.saves).toEqual([])
		expect(a.server.uploads).toHaveLength(1)
	})

	it('keeps a request made after a reconnect when the login check of the old connection ends', async () => {
		const read = gate()
		let reads = 0
		const range = {
			nextPreKeyId: 1 + BATCH,
			firstUnuploadedPreKeyId: 1 + BATCH,
			pendingPreKeyUpload: {}
		}
		const creds = Object.assign(initAuthCreds(), range)
		const disk: Disk = new Map([[String(BATCH), creds.noiseKey]])
		const a = account({
			creds,
			disk,
			autoConnect: false,
			count: () => BATCH,
			onUpload: () => 'no answer',
			store: makeStore(disk, op => (op === 'get' && ++reads === 1 ? read.wait : undefined))
		})
		a.login()
		await waitFor(() => reads === 1)
		await a.sock.disconnect()
		void a.sock.connect().catch(() => {})
		const upload = a.sock.uploadPreKeys().catch(() => {})
		await waitFor(() => a.log.includes('registration'))
		read.release()
		await settle()

		expect(a.creds.pendingPreKeyUpload).toBeTruthy()
		await a.sock.disconnect()
		await upload
	})

	it('does not reserve a new repair range from an obsolete read', async () => {
		const read = gate()
		let reading = false
		const range = { nextPreKeyId: 1 + BATCH, firstUnuploadedPreKeyId: 1, pendingPreKeyUpload: {} }
		const a = account({
			creds: Object.assign(initAuthCreds(), range),
			autoConnect: false,
			missingBundle: true,
			store: makeStore(new Map(), () => {
				reading = true
				return read.wait
			})
		})
		void a.sock.connect().catch(() => {})
		const old = a.sock.digestKeyBundle().catch(() => {})
		await waitFor(() => reading)
		await a.sock.disconnect()
		void a.sock.connect().catch(() => {})
		read.release()
		await old
		await turn()
		expect(a.creds).toMatchObject(range)
		expect(a.log).not.toContain('registration')
	})

	it('does not schedule another attempt after a disconnect cancels the upload', async () => {
		const a = account({ autoConnect: false, onUpload: () => 'no answer' })
		void a.sock.connect().catch(() => {})
		const pending = a.sock.uploadPreKeys().catch(() => {})
		await waitFor(() => a.log.includes('registration'))
		const timers = jest.spyOn(globalThis, 'setTimeout')
		await a.sock.disconnect()
		await turn()
		expect(timers.mock.calls.some(([, ms]) => ms === 1000)).toBe(false)
		await pending
	})
})

describe('a login that gets no answer', () => {
	it('opens after a minute if the store hangs, and still replaces a missing key later', async () => {
		const pass = useFakeClock()
		const range = { nextPreKeyId: 1 + BATCH, firstUnuploadedPreKeyId: 1 + BATCH }
		const read = gate()
		const disk: Disk = new Map()
		const creds = Object.assign(initAuthCreds(), range)
		const a = account({ creds, disk, count: () => 800, store: makeStore(disk, () => read.wait) })
		a.login()
		await settle()
		await pass(59_999)
		expect(a.log).not.toContain('open')
		await pass(1)
		expect(a.log).toContain('open')

		read.release()
		await waitFor(() => a.server.uploads.length > 0)
		expect(a.server.uploads).toEqual([idsFrom(1 + BATCH)])
	})

	// a caller can turn the time limit of requests off
	it.each([120_000, undefined])('opens if the key count never arrives (time limit: %s)', async queryTimeout => {
		const pass = useFakeClock()
		const a = account({ count: () => undefined, queryTimeout })
		a.login()
		await settle()
		await pass(60_000)
		expect(a.steps('active', 'open')).toEqual(['active', 'open'])
	})

	it('opens if `active` is never answered', async () => {
		const pass = useFakeClock()
		const a = account({ answersActive: false, queryTimeout: undefined })
		a.login()
		await waitFor(() => a.log.includes('active'))
		await pass(60_000)
		expect(a.log).toContain('open')
	})
})
