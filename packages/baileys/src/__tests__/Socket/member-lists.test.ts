import { afterEach, describe, expect, it, jest } from '@jest/globals'
import P from 'pino'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { LIDMapping, SignalDataSet, SignalDataTypeMap, SignalKeyStore } from '../../Types'
import { initAuthCreds } from '../../Utils/auth-utils'
import { type BinaryNode, decodeBinaryNode, encodeBinaryNode } from '../../WABinary'

class FakeSocketClient extends AbstractSocketClient {
	sent: BinaryNode[] = []
	get isOpen() {
		return !this.isClosed
	}
	isClosed = false
	get isClosing() {
		return false
	}
	get isConnecting() {
		return false
	}
	connect() {
		this.isClosed = false
	}
	async close() {
		this.isClosed = true
	}
	send(data: Uint8Array | string, cb?: (err?: Error) => void) {
		cb?.()
		if (typeof data !== 'string') {
			void decodeBinaryNode(Buffer.from(data))
				.then(node => this.sent.push(node))
				.catch(() => {})
		}

		return true
	}
}

/** what received frames wait for, like for a turn in a busy process */
let beforeFrames: Promise<unknown> | undefined

jest.unstable_mockModule('../../Utils/noise-handler', () => ({
	verifyNoiseCertificateChain: () => {},
	makeNoiseHandler: () => ({
		encodeFrame: (data: Uint8Array) => data,
		encrypt: (data: Uint8Array) => data,
		processHandshake: async () => new Uint8Array(),
		finishInit: async () => {},
		decodeFrame: async (data: Uint8Array, onFrame: (frame: BinaryNode) => void) => {
			const frame = await decodeBinaryNode(Buffer.from(data))
			await beforeFrames
			onFrame(frame)
		}
	})
}))

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')

const GROUP = '120363000000000001@g.us'

const nextPass = () => new Promise<void>(resolve => setImmediate(resolve))
const until = async (condition: () => boolean, ms = 0) => {
	for (let i = 0; i < 5_000 && !condition(); i++) await (ms ? new Promise(r => setTimeout(r, ms / 10)) : nextPass())
	expect(condition()).toBe(true)
}

const members = (account: number, count: number): LIDMapping[] =>
	Array.from({ length: count }, (_, i) => ({
		lid: `${100_000_000 + account * 10_000 + i}@lid`,
		pn: `${4_900_000_000 + account * 10_000 + i}@s.whatsapp.net`
	}))

const pair = (pn: number, lid: number): LIDMapping => ({ lid: `${lid}@lid`, pn: `${pn}@s.whatsapp.net` })

const participants = (pairs: LIDMapping[]): BinaryNode[] =>
	pairs.map(({ lid, pn }) => ({ tag: 'participant', attrs: { jid: lid, phone_number: pn } }))

const added = (pairs: LIDMapping[], attrs = {}): BinaryNode => ({
	tag: 'notification',
	attrs: { id: 'gp2-1', from: GROUP, type: 'w:gp2', t: '1700000000', ...attrs },
	content: [{ tag: 'add', attrs: {}, content: participants(pairs) }]
})

/** keeps the process busy, like a slow disk does */
const block = (ms: number) => {
	for (const end = performance.now() + ms; performance.now() < end; );
}

const gate = () => {
	let open!: () => void
	const opened = new Promise<void>(resolve => (open = resolve))
	return { open, opened }
}

describe('member lists of many accounts at once', () => {
	const clients: { destroy(): Promise<void> }[] = []

	afterEach(async () => {
		jest.restoreAllMocks()
		beforeFrames = undefined
		await Promise.all(clients.splice(0).map(sock => sock.destroy()))
	})

	const makeClient = (
		account = 0,
		data: Record<string, Record<string, unknown>> = {},
		config: Partial<Parameters<typeof makeWASocket>[0]> = {}
	) => {
		/** how many pairs each save had */
		const saves: number[] = []
		const store = {
			beforeSave: undefined as ((pairs: Record<string, unknown>) => Promise<unknown> | void) | undefined
		}
		const keys: SignalKeyStore = {
			get: async (type, ids) => {
				const found: { [id: string]: SignalDataTypeMap[typeof type] } = {}
				for (const id of ids) {
					const value = data[type]?.[id]
					if (value !== undefined) found[id] = value as SignalDataTypeMap[typeof type]
				}

				return found
			},
			set: async (update: SignalDataSet) => {
				if (update['lid-mapping']) {
					await store.beforeSave?.(update['lid-mapping'])
					saves.push(Object.keys(update['lid-mapping']).length / 2)
				}

				for (const [type, records] of Object.entries(update)) {
					data[type] ??= {}
					for (const [id, value] of Object.entries(records)) {
						if (value === null) delete data[type][id]
						else data[type][id] = value
					}
				}
			}
		}
		const creds = initAuthCreds()
		creds.me = { id: `1555${1_000_000 + account}:1@s.whatsapp.net`, name: 'Me' }
		const sock = makeWASocket({
			...DEFAULT_CONNECTION_CONFIG,
			auth: { creds, keys },
			logger: P({ level: 'silent' }),
			fireInitQueries: false,
			markOnlineOnConnect: false,
			transactionOpts: { maxCommitRetries: 1, delayBetweenTriesMs: 1 },
			...config
		})
		clients.push(sock)
		const ws = sock.ws as unknown as FakeSocketClient
		return {
			sock,
			data,
			store,
			saves,
			saved: () => Object.keys(data['lid-mapping'] ?? {}).filter(id => !id.endsWith('_reverse')).length,
			lidOf: (pn: string) => data['lid-mapping']?.[pn.split('@')[0]!],
			receive: async (node: BinaryNode) => void ws.emit('message', await encodeBinaryNode(node)),
			acked: () => ws.sent.some(({ tag, attrs }) => tag === 'ack' && attrs.id === 'gp2-1'),
			sent: ws.sent
		}
	}

	/** takes the next turns, so that the pairs of others have to wait */
	const keepBusy = async () => {
		const others = Array.from({ length: 10 }, (_, i) => makeClient(80 + i))
		await nextPass()
		for (const [i, { receive, store }] of others.entries()) {
			store.beforeSave = () => block(5)
			await receive(added(members(80 + i, 256)))
		}
	}

	it('are handled at once, then saved one after the other, and acked after that', async () => {
		const accounts = Array.from({ length: 40 }, (_, i) => makeClient(i))
		let handled = 0
		for (const { sock, store } of accounts) {
			sock.ev.on('group-participants.update', () => void handled++)
			store.beforeSave = () => block(5)
		}

		await nextPass()
		await Promise.all(accounts.map((account, i) => account.receive(added(members(i, 150)))))
		const total = () => accounts.reduce((sum, { saves }) => sum + saves.length, 0)
		const waiting = new Set(accounts)
		let most = 0
		for (let pass = 0; pass < 5_000 && waiting.size; pass++) {
			const before = total()
			await nextPass()
			for (const { sock } of accounts) sock.ev.flush()
			if (pass === 2) expect(handled).toBe(40)
			most = Math.max(most, total() - before)
			for (const account of waiting) {
				if (!account.acked()) continue
				expect(account.saves).toEqual([150])
				waiting.delete(account)
			}
		}

		expect(waiting.size).toBe(0)
		expect(most).toBe(1)
	})

	it('with thousands of members are saved in parts', async () => {
		const { receive, saves, acked } = makeClient()
		await nextPass()
		await receive(added(members(1, 1_000)))
		await until(acked)
		expect(saves).toEqual([256, 256, 256, 232])
	})

	it('do not wait for a store that hangs or fails', async () => {
		const [hanging, failing, other] = [0, 1, 2].map(i => makeClient(i))
		await nextPass()
		hanging!.store.beforeSave = () => new Promise(() => {})
		failing!.store.beforeSave = async () => {
			throw new Error('store is down')
		}

		await hanging!.receive(added(members(0, 256)))
		await failing!.receive(added(members(1, 256)))
		await other!.receive(added(members(2, 256)))
		await until(() => other!.acked() && failing!.acked())
		expect(other!.saved()).toBe(256)
		expect(hanging!.acked()).toBe(false)
	})

	it('are not acked if the socket ends before their pairs are saved', async () => {
		const { sock, data, receive, acked, saves } = makeClient()
		await nextPass()
		await keepBusy()
		await receive(added(members(1, 256)))
		await nextPass()
		await sock.end(undefined)
		for (let i = 0; i < 50; i++) await nextPass()
		expect([saves, acked()]).toEqual([[], false])

		// the server sends it again
		const again = makeClient(0, data)
		await nextPass()
		await again.receive(added(members(1, 256)))
		await until(again.acked)
		expect(again.saved()).toBe(256)
	})

	it('are still saved after disconnect(), which keeps the socket', async () => {
		const { sock, receive, saved } = makeClient()
		await nextPass()
		await keepBusy()
		await receive(added(members(1, 256)))
		await nextPass()
		await sock.disconnect()
		await until(() => saved() === 256)
	})

	describe('what comes behind a list', () => {
		it('finds the pairs of the list and the session that moved with them', async () => {
			const [member] = members(1, 1)
			const [pn, lid] = [member!.pn.split('@')[0], member!.lid.split('@')[0]]
			const session = Buffer.from('not a real session')
			const { sock, data, receive } = makeClient(0, { session: { [`${pn}.0`]: session } })
			const read: unknown[] = []
			const { decryptMessage } = sock.signalRepository
			jest.spyOn(sock.signalRepository, 'migrateSession').mockImplementation(async () => {
				data.session = { [`${lid}_1.0`]: session }
				return { migrated: 1, skipped: 0, total: 1 }
			})
			jest.spyOn(sock.signalRepository, 'decryptMessage').mockImplementation(async options => {
				await decryptMessage(options).catch(() => {})
				read.push(data['lid-mapping']?.[pn!], Object.keys(data.session!))
				throw new Error('not a real message')
			})
			await nextPass()
			await keepBusy()
			await receive(added(members(1, 256)))
			await receive({
				tag: 'message',
				attrs: {
					id: 'm1',
					from: GROUP,
					participant: member!.lid,
					addressing_mode: 'lid',
					type: 'text',
					t: '1700000001'
				},
				content: [{ tag: 'enc', attrs: { type: 'msg', v: '2' }, content: Buffer.from([1]) }]
			})
			await until(() => read.length > 0)
			expect(read).toEqual([lid, [`${lid}_1.0`]])
		})

		it('does not wait if it is about someone else', async () => {
			const { sock, receive, acked } = makeClient()
			await nextPass()
			await keepBusy()
			await receive(added(members(1, 256)))
			await nextPass()
			const [other] = members(2, 1)
			expect(await sock.signalRepository.lidMapping.getPNForLID(other!.lid)).toBeNull()
			expect(acked()).toBe(false)
		})

		it('replaces the sender key before the app hears of a removal', async () => {
			const [gone] = members(1, 1)
			const { sock, receive } = makeClient(0, { 'sender-key-memory': { [GROUP]: { [gone!.lid]: true } } })
			const { groupSenderKeys } = sock as unknown as {
				groupSenderKeys: { hasCurrentKey(group: string, jid: string): Promise<boolean> }
			}
			let current: Promise<boolean> | undefined
			sock.ev.on('group-participants.update', ({ action }) => {
				if (action === 'remove') current = groupSenderKeys.hasCurrentKey(GROUP, gone!.lid)
			})
			await nextPass()
			expect(await groupSenderKeys.hasCurrentKey(GROUP, gone!.lid)).toBe(true)
			await keepBusy()
			await receive(added(members(2, 256)))
			await receive({
				...added([]),
				attrs: { id: 'gp2-2', from: GROUP, type: 'w:gp2', t: '1700000001' },
				content: [{ tag: 'remove', attrs: {}, content: participants([gone!]) }]
			})
			for (let i = 0; i < 100 && !current; i++) {
				await nextPass()
				sock.ev.flush()
			}

			expect(await current).toBe(false)
		})
	})

	it('replace an older pair that is still being saved', async () => {
		const { sock, store, receive, acked, lidOf } = makeClient()
		const saving = gate()
		await nextPass()
		await keepBusy()
		store.beforeSave = pairs => (pairs['111'] === '901' ? saving.opened : undefined)
		const older = sock.learnLIDMappings([pair(111, 901)])
		await receive(added([...members(1, 255), pair(111, 902)]))
		for (let i = 0; i < 50; i++) await nextPass()
		saving.open()
		await older
		await until(acked)
		expect(lidOf(pair(111, 0).pn)).toBe('902')
	})

	it('of a login are saved even if a newer pair could not be', async () => {
		const { sock, store, receive, sent, lidOf } = makeClient()
		store.beforeSave = async pairs => {
			if (pairs['111'] === '902') throw new Error('store is down')
		}

		await nextPass()
		await receive({
			tag: 'ib',
			attrs: { from: 's.whatsapp.net' },
			content: [{ tag: 'dirty', attrs: { type: 'groups' } }]
		})
		const request = () => sent.find(({ attrs }) => attrs.xmlns === 'w:g2')
		await until(() => !!request())
		await keepBusy()
		await receive({
			tag: 'iq',
			attrs: { type: 'result', id: request()!.attrs.id!, from: '@g.us' },
			content: [
				{
					tag: 'groups',
					attrs: {},
					content: [
						{
							tag: 'group',
							attrs: { id: '120363000000000001', creation: '1700000000', subject: 'Group' },
							content: participants([...members(1, 255), pair(111, 901)])
						}
					]
				}
			]
		})
		await expect(sock.learnLIDMappings([pair(111, 902)])).rejects.toThrow('store is down')
		await until(() => sent.some(({ attrs }) => attrs.xmlns === 'urn:xmpp:whatsapp:dirty'))
		expect(lidOf(pair(111, 0).pn)).toBe('901')
	})
})

describe('frames that wait when the connection ends', () => {
	const connect = async () => {
		const sock = makeWASocket({
			...DEFAULT_CONNECTION_CONFIG,
			auth: { creds: initAuthCreds(), keys: { get: async () => ({}), set: async () => {} } },
			logger: P({ level: 'silent' }),
			fireInitQueries: false
		})
		const closed = new Promise<unknown>(resolve =>
			sock.ev.on('connection.update', ({ connection, lastDisconnect }) => {
				if (connection === 'close') resolve(lastDisconnect?.error)
			})
		)
		await nextPass()
		const waiting = gate()
		beforeFrames = waiting.opened
		const receive = async (node: BinaryNode) => void sock.ws.emit('message', await encodeBinaryNode(node))
		return { sock, closed, receive, waiting }
	}

	const loggedOut: BinaryNode = {
		tag: 'stream:error',
		attrs: { code: '401' },
		content: [{ tag: 'conflict', attrs: { type: 'device_removed' } }]
	}

	afterEach(() => (beforeFrames = undefined))

	it.each(['close', 'error'])('still tell why, before the %s of the transport is reported', async event => {
		const { sock, closed, receive, waiting } = await connect()
		await receive(loggedOut)
		sock.ws.emit(event, new Error('reset'))
		for (let i = 0; i < 10; i++) await nextPass()
		waiting.open()
		expect(await closed).toMatchObject({ output: { statusCode: 401 } })
	})

	it('are dropped if we ended it', async () => {
		const { sock, receive, waiting } = await connect()
		const frames: unknown[] = []
		sock.ws.on('frame', frame => frames.push(frame))
		await receive({ tag: 'presence', attrs: { from: '1@lid' } })
		await sock.end(undefined)
		waiting.open()
		for (let i = 0; i < 10; i++) await nextPass()
		expect(frames).toEqual([])
	})
})
