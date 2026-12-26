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
	onUpload?: () => 'confirm' | 'error' | 'no answer'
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

				answer(reaction === 'error' ? [{ tag: 'error', attrs: { code: '500', text: 'no' } }] : [])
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
		const made = jest.spyOn(Curve, 'generateKeyPair')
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
		expect(made).toHaveBeenCalledTimes(BATCH)
	})

	it('makes no keys after the socket has ended, as another one may use the store by now', async () => {
		const a = account({})
		await a.sock.end(undefined)
		const made = jest.spyOn(Curve, 'generateKeyPair')

		await expect(a.sock.uploadPreKeys()).rejects.toMatchObject({ output: { statusCode: 428 } })

		expect(made).not.toHaveBeenCalled()
		expect(a.disk.size).toBe(0)
	})

	it('repeats an unconfirmed upload even when the server now reports eight keys', async () => {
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
		a.login()
		await waitFor(() => a.log.includes('open'))
		expect(a.steps('registration', 'active')).toEqual(['registration', 'active'])
		expect(a.creds).toMatchObject({ firstUnuploadedPreKeyId: 813 + BATCH, preKeyUploadPending: false })
		await low
		await a.sock.disconnect()
		a.log.length = 0
		a.login()
		await waitFor(() => a.log.includes('open'))
		expect(a.log).not.toContain('registration')
	})

	it('does not send the keys again if only the confirmation got lost', async () => {
		let count = 0
		const a = account({ count: () => count, autoConnect: false, onUpload: () => 'no answer' })
		void a.sock.connect().catch(() => {})
		const low = a.sock.uploadPreKeys().catch(() => {})
		await waitFor(() => a.log.includes('registration'))
		await a.sock.disconnect()
		await low
		expect(a.creds.preKeyUploadPending).toBe(true)

		// the server gave two of the keys to others, whose messages arrive after `active`
		count = BATCH - 2
		a.login()
		await waitFor(() => a.log.includes('open'))

		expect(a.server.uploads).toHaveLength(1)
		expect(a.creds.preKeyUploadPending).toBe(false)
	})

	it('counts a batch as uploaded once a login has found it on the server', async () => {
		let count = 0
		let reaction: 'confirm' | 'no answer' = 'no answer'
		const a = account({ count: () => count, autoConnect: false, onUpload: () => reaction })
		void a.sock.connect().catch(() => {})
		const low = a.sock.uploadPreKeys().catch(() => {})
		await waitFor(() => a.log.includes('registration'))
		await a.sock.disconnect()
		await low

		count = BATCH - 2
		reaction = 'confirm'
		a.login()
		await waitFor(() => a.log.includes('open'))
		await a.sock.uploadPreKeys()

		expect(a.server.uploads).toEqual([idsFrom(1), idsFrom(1 + BATCH)])
	})

	it('keeps a request whose upload runs when a slow login check ends', async () => {
		const pass = useFakeClock()
		const read = gate()
		const range = { nextPreKeyId: 1 + BATCH, firstUnuploadedPreKeyId: 1 + BATCH, preKeyUploadPending: true }
		const creds = Object.assign(initAuthCreds(), range)
		const disk: Disk = new Map([[String(BATCH), creds.noiseKey]])
		const a = account({
			creds,
			disk,
			autoConnect: false,
			count: () => BATCH,
			onUpload: () => 'no answer',
			store: makeStore(disk, () => read.wait)
		})
		a.login()
		await settle()
		await pass(60_000)
		expect(a.log).toContain('open')

		const upload = a.sock.uploadPreKeys().catch(() => {})
		read.release()
		await waitFor(() => a.log.includes('registration'))
		await a.sock.disconnect()
		await upload

		expect(a.creds.preKeyUploadPending).toBe(true)
	})

	it.each([
		['the same keys', false],
		['new keys, as one was used', true]
	])('repeats a newer upload of %s that failed after the late confirmation of an older one', async (_, isKeyUsed) => {
		const pass = useFakeClock()
		const a = account({ autoConnect: false, count: () => 8, onUpload: () => 'no answer' })
		void a.sock.connect().catch(() => {})
		const older = a.sock.uploadPreKeys().catch(() => {})
		await settle()
		await pass(defaults.UPLOAD_TIMEOUT)
		await older
		if (isKeyUsed) a.disk.delete('3')
		const newer = a.sock.uploadPreKeys().catch(() => {})
		await settle()
		expect(a.server.uploads).toEqual([idsFrom(1), idsFrom(isKeyUsed ? 1 + BATCH : 1)])

		a.lateAnswers[0]!()
		await settle()
		// the older keys count as uploaded, but the newer request stays
		expect(a.creds).toMatchObject({ firstUnuploadedPreKeyId: 1 + BATCH, preKeyUploadPending: true })

		await a.sock.disconnect()
		await newer
		a.login()
		await settle()
		expect(a.server.uploads.slice(2)).toEqual([idsFrom(1 + BATCH)])
	})

	it.each(['key count', 'read'])(
		'keeps a request whose upload failed during a login check with a slow %s',
		async slow => {
			const pass = useFakeClock()
			const read = gate()
			let reads = 0
			const range = { nextPreKeyId: 1 + BATCH, firstUnuploadedPreKeyId: 1 + BATCH }
			const creds = Object.assign(initAuthCreds(), range)
			const disk: Disk = new Map([[String(BATCH), creds.noiseKey]])
			const a = account({
				creds,
				disk,
				queryTimeout: 120_000,
				count: () => (slow === 'read' ? BATCH : undefined),
				onUpload: () => 'error',
				store: makeStore(disk, op => (slow === 'read' && op === 'get' && ++reads === 1 ? read.wait : undefined))
			})
			a.login()
			await settle()
			const upload = a.sock.uploadPreKeys().catch((err: Error) => err)
			await settle()
			for (const ms of [1_000, 2_000, 4_000]) await pass(ms)
			expect(await upload).toBeInstanceOf(Error)
			expect(a.server.uploads).toHaveLength(4)
			expect(a.log).not.toContain('open')

			read.release()
			a.lateAnswers[0]?.([{ tag: 'count', attrs: { value: String(BATCH) } }])
			await waitFor(() => a.log.includes('open'))

			expect(a.creds).toMatchObject({ firstUnuploadedPreKeyId: 1 + BATCH, preKeyUploadPending: true })
		}
	)

	it('keeps a request whose upload was already running when the login check began', async () => {
		const range = { nextPreKeyId: 1 + BATCH, firstUnuploadedPreKeyId: 1 + BATCH }
		const creds = Object.assign(initAuthCreds(), range)
		const disk: Disk = new Map([[String(BATCH), creds.noiseKey]])
		const a = account({ creds, disk, autoConnect: false, count: () => BATCH, onUpload: () => 'no answer' })
		void a.sock.connect().catch(() => {})
		const upload = a.sock.uploadPreKeys().catch(() => {})
		await waitFor(() => a.log.includes('registration'))
		a.sock.ws.emit('CB:success', { tag: 'success', attrs: {} })
		await waitFor(() => a.log.includes('open'))

		expect(a.creds).toMatchObject({ firstUnuploadedPreKeyId: 1 + BATCH, preKeyUploadPending: true })
		await a.sock.disconnect()
		await upload
	})

	it('changes nothing when a login check ends after its connection, as another socket may use the store by now', async () => {
		const read = gate()
		let isReading = false
		const range = { nextPreKeyId: 1 + BATCH, firstUnuploadedPreKeyId: 1, preKeyUploadPending: true }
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

	it('counts a batch as uploaded even while an upload of the last connection waits for the store', async () => {
		const pass = useFakeClock()
		const blocked = gate()
		let isBlocked = false
		const disk: Disk = new Map()
		const store = makeStore(disk, () => (isBlocked ? blocked.wait : undefined))
		const a = account({
			disk,
			store,
			autoConnect: false,
			queryTimeout: 5_000,
			count: () => BATCH,
			onUpload: () => 'no answer'
		})
		void a.sock.connect().catch(() => {})
		const old = a.sock.uploadPreKeys().catch(() => {})
		await settle()
		isBlocked = true
		await pass(5_000)
		await pass(1_000)
		await a.sock.disconnect()

		isBlocked = false
		a.login()
		await waitFor(() => a.log.includes('open'))
		expect(a.creds).toMatchObject({ firstUnuploadedPreKeyId: 1 + BATCH, preKeyUploadPending: false })
		blocked.release()
		await old
		expect(a.server.uploads).toHaveLength(1)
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

	it('saves the credentials as often as before in a login that uploads keys', async () => {
		const a = account({})
		a.login()
		await waitFor(() => a.log.includes('open'))
		expect(a.saves.filter(update => 'preKeyUploadPending' in update)).toEqual([])
		expect(a.saves.filter(update => 'nextPreKeyId' in update || 'firstUnuploadedPreKeyId' in update)).toHaveLength(2)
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
		expect(a.creds).toMatchObject({ firstUnuploadedPreKeyId: 1 + BATCH, preKeyUploadPending: false })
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

		expect(a.steps('registration', 'active', 'open')).toEqual(['registration', 'active', 'open'])
		expect(a.server.uploads).toHaveLength(1)
	})

	it('sends the same keys again after an error, but not if one was used while no answer came', async () => {
		const pass = useFakeClock()
		const reactions = ['error', 'no answer', 'confirm'] as const
		const server = makeServer()
		const { sock, disk } = account({
			server,
			queryTimeout: 5_000,
			onUpload: () => reactions[server.uploads.length - 1]!
		})
		const upload = sock.uploadPreKeys()
		await settle()
		await pass(1_000)
		expect(server.uploads).toEqual([idsFrom(1), idsFrom(1)])

		disk.delete('3')
		await pass(5_000)
		await pass(2_000)
		await upload

		expect(server.uploads.slice(2)).toEqual([idsFrom(1 + BATCH)])
	})

	it('reads the keys again if an error follows an upload without an answer', async () => {
		const pass = useFakeClock()
		const reactions = ['no answer', 'error', 'confirm'] as const
		const server = makeServer()
		const { sock, disk } = account({
			server,
			queryTimeout: 5_000,
			onUpload: () => reactions[server.uploads.length - 1]!
		})
		const upload = sock.uploadPreKeys()
		await settle()
		await pass(5_000)
		await pass(1_000)
		expect(server.uploads).toEqual([idsFrom(1), idsFrom(1)])

		disk.delete('3')
		await pass(2_000)
		await upload

		expect(server.uploads.slice(2)).toEqual([idsFrom(1 + BATCH)])
	})

	it('reads the keys again if the upload without an answer was on an earlier connection', async () => {
		const pass = useFakeClock()
		const reactions = ['no answer', 'error', 'confirm'] as const
		const server = makeServer()
		const a = account({ server, autoConnect: false, onUpload: () => reactions[server.uploads.length - 1]! })
		void a.sock.connect().catch(() => {})
		const first = a.sock.uploadPreKeys().catch(() => {})
		await settle()
		await a.sock.disconnect()
		await first
		a.login()
		await settle()
		expect(server.uploads).toEqual([idsFrom(1), idsFrom(1)])

		a.disk.delete('3')
		await pass(1_000)

		expect(server.uploads.slice(2)).toEqual([idsFrom(1 + BATCH)])
	})

	it('keeps a request made after a reconnect when the login check of the old connection ends', async () => {
		const read = gate()
		let reads = 0
		const range = { nextPreKeyId: 1 + BATCH, firstUnuploadedPreKeyId: 1 + BATCH, preKeyUploadPending: true }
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

		expect(a.creds.preKeyUploadPending).toBe(true)
		await a.sock.disconnect()
		await upload
	})

	it('does not reserve a new repair range from an obsolete read', async () => {
		const read = gate()
		let reading = false
		const range = { nextPreKeyId: 1 + BATCH, firstUnuploadedPreKeyId: 1 }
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
