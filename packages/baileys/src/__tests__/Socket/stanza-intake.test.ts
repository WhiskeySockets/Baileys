import { afterEach, describe, expect, it, jest } from '@jest/globals'
import { deflateSync } from 'node:zlib'
import P from 'pino'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { LIDMapping, SignalDataSet, SignalDataTypeMap, SignalKeyStore } from '../../Types'
import { initAuthCreds } from '../../Utils/auth-utils'
import { type BinaryNode, decodeBinaryNode, encodeBinaryNode } from '../../WABinary'

class FakeSocketClient extends AbstractSocketClient {
	sent: BinaryNode[] = []
	get isOpen() {
		return true
	}
	get isClosed() {
		return false
	}
	get isClosing() {
		return false
	}
	get isConnecting() {
		return false
	}
	connect() {}
	async close() {}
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

jest.unstable_mockModule('../../Utils/noise-handler', () => ({
	verifyNoiseCertificateChain: () => {},
	makeNoiseHandler: () => ({
		encodeFrame: (data: Uint8Array) => data,
		encrypt: (data: Uint8Array) => data,
		processHandshake: async () => new Uint8Array(),
		finishInit: async () => {},
		decodeFrame: async (data: Uint8Array, onFrame: (frame: BinaryNode) => void) =>
			onFrame(await decodeBinaryNode(Buffer.from(data)))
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

const gate = () => {
	let open!: () => void
	const opened = new Promise<void>(resolve => (open = resolve))
	return { open, opened }
}

describe('member lists of many accounts at once', () => {
	const clients: { destroy(): Promise<void> }[] = []

	afterEach(async () => {
		jest.restoreAllMocks()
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

	/** takes the next turns, so that the lists of others are held */
	const keepBusy = async () => {
		const others = Array.from({ length: 10 }, (_, i) => makeClient(80 + i))
		await nextPass()
		for (const [i, { receive }] of others.entries()) await receive(added(members(80 + i, 256)))
	}

	it('are saved one after the other, before their acks', async () => {
		const accounts = Array.from({ length: 100 }, (_, i) => makeClient(i))
		await nextPass()
		await Promise.all(accounts.map((account, i) => account.receive(added(members(i, 150)))))
		const total = () => accounts.reduce((sum, { saves }) => sum + saves.length, 0)
		const waiting = new Set(accounts)
		let most = 0
		for (let pass = 0; pass < 5_000 && waiting.size; pass++) {
			const before = total()
			await nextPass()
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

	it.each(['disconnect', 'end'] as const)('leave no trace if the connection ends first with %s()', async how => {
		const { sock, data, receive, acked, saves } = makeClient()
		const events: unknown[] = []
		sock.ev.on('group-participants.update', event => events.push(event))
		await nextPass()
		await keepBusy()
		await receive(added(members(1, 256)))
		await nextPass()
		await (how === 'end' ? sock.end(undefined) : sock.disconnect())
		for (let i = 0; i < 50; i++) await nextPass()
		expect([events, saves, acked()]).toEqual([[], [], false])

		// the server sends it again
		const again = makeClient(0, data)
		again.sock.ev.on('group-participants.update', event => events.push(event))
		await nextPass()
		await again.receive(added(members(1, 256)))
		await until(again.acked)
		again.sock.ev.flush()
		expect(events).toHaveLength(1)
		expect(again.saved()).toBe(256)
	})

	it('are handled on the next connection of the same socket', async () => {
		const { sock, receive, acked, saved } = makeClient()
		await nextPass()
		await keepBusy()
		await receive(added(members(1, 256)))
		await nextPass()
		await sock.disconnect()
		void sock.connect().catch(() => {})
		await nextPass()
		await receive(added(members(1, 256)))
		await until(acked)
		expect(saved()).toBe(256)
	})

	it('do not hide why the server closed the connection, and nothing behind them is lost', async () => {
		const { sock, receive, saves, acked } = makeClient()
		const decrypt = jest.spyOn(sock.signalRepository, 'decryptMessage')
		const closed = new Promise<unknown>(resolve =>
			sock.ev.on('connection.update', ({ connection, lastDisconnect }) => {
				if (connection === 'close') resolve(lastDisconnect?.error)
			})
		)
		await nextPass()
		await keepBusy()
		await receive(added(members(1, 256)))
		await receive({
			tag: 'message',
			attrs: { id: 'm1', from: members(1, 1)[0]!.pn, type: 'text', t: '1700000001' },
			content: [{ tag: 'enc', attrs: { type: 'msg', v: '2' }, content: Buffer.from([1]) }]
		})
		await receive({
			tag: 'stream:error',
			attrs: { code: '401' },
			content: [{ tag: 'conflict', attrs: { type: 'device_removed' } }]
		})
		expect(await closed).toMatchObject({ output: { statusCode: 401 } })
		for (let i = 0; i < 100; i++) await nextPass()
		// decrypting the message would use up its key, and the app would never get it
		expect(decrypt).not.toHaveBeenCalled()
		expect([saves, acked()]).toEqual([[], false])
	})

	it('of a closed connection do not reach the next one while they are still decoded', async () => {
		const { sock, receive, sent, saves } = makeClient()
		await nextPass()
		await keepBusy()
		await receive(added(members(1, 256)))
		await nextPass()
		const tail = await encodeBinaryNode(added(members(2, 1), { id: 'tail' }))
		sock.ws.emit('message', Buffer.concat([Buffer.from([2]), deflateSync(tail.subarray(1))]))
		void sock.disconnect()
		await nextPass()
		void sock.connect().catch(() => {})
		await receive(added(members(3, 1), { id: 'new' }))
		await until(() => sent.some(({ attrs }) => attrs.id === 'new'))
		await new Promise(resolve => setTimeout(resolve, 50))
		expect(sent.filter(({ tag }) => tag === 'ack').map(({ attrs }) => attrs.id)).toEqual(['new'])
		expect(saves).toEqual([1])
	})

	it('do not hold the reply to any of our pings', async () => {
		const { sock, receive, sent } = makeClient(0, {}, { keepAliveIntervalMs: 10 })
		await nextPass()
		sock.ws.emit('open')
		sock.ws.emit('frame', new Uint8Array())
		const pings = () => sent.filter(({ attrs }) => attrs.xmlns === 'w:p').map(({ attrs }) => attrs.id!)
		await until(() => pings().length > 1, 60)
		const [first, second] = pings()
		await keepBusy()
		const frames: unknown[] = []
		sock.ws.on('frame', ({ attrs }: BinaryNode) => frames.push(attrs.id))
		await receive(added(members(1, 256)))
		for (const id of [first!, second!, first!, 'other']) {
			await receive({ tag: 'iq', attrs: { id, from: 's.whatsapp.net', type: 'result' } })
		}

		await nextPass()
		// the second reply to the first ping is no answer to a ping any more
		expect(frames).toEqual([first, second])
	})

	it('hold replies to queries, but not pings', async () => {
		const { sock, receive, sent } = makeClient()
		await nextPass()
		await keepBusy()
		const frames: unknown[] = []
		sock.ws.on('frame', ({ attrs }: BinaryNode) => frames.push(attrs.id))
		await receive(added(members(1, 256)))
		const reply = sock.query({ tag: 'iq', attrs: { id: 'q1', to: 's.whatsapp.net', type: 'get' } })
		await receive({ tag: 'iq', attrs: { id: 'q1', from: 's.whatsapp.net', type: 'result' } })
		await receive({ tag: 'iq', attrs: { id: 'p1', from: 's.whatsapp.net', type: 'get', xmlns: 'urn:xmpp:ping' } })
		await nextPass()
		expect(frames).toEqual(['p1'])
		await until(() => sent.some(({ attrs }) => attrs.id === 'p1' && attrs.type === 'result'))
		await reply
		expect(frames).toEqual(['p1', 'gp2-1', 'q1'])
	})

	it('go on after a listener of the app throws', async () => {
		const { sock, receive, acked } = makeClient()
		await nextPass()
		await keepBusy()
		sock.ws.on('CB:notification', () => {
			throw new Error('bug in the app')
		})
		const ids: unknown[] = []
		sock.ws.on('CB:presence', ({ attrs }: BinaryNode) => ids.push(attrs.id))
		await receive(added(members(1, 256)))
		await receive({ tag: 'presence', attrs: { id: 'after', from: members(1, 1)[0]!.lid } })
		await until(() => acked() && ids.length > 0)
		expect(ids).toEqual(['after'])
	})

	describe('what comes behind a list', () => {
		it('finds the pairs of the list', async () => {
			const { sock, receive, lidOf } = makeClient()
			const [member] = members(1, 1)
			const found: unknown[] = []
			jest.spyOn(sock.signalRepository, 'decryptMessage').mockImplementation(async () => {
				found.push(lidOf(member!.pn))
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
			await until(() => found.length > 0)
			expect(found[0]).toBe(member!.lid.split('@')[0])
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
