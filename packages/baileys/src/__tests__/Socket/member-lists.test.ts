import { afterEach, describe, expect, it, jest } from '@jest/globals'
import P from 'pino'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { LIDMapping, SignalDataSet, SignalDataTypeMap, SignalKeyStore } from '../../Types'
import { initAuthCreds } from '../../Utils/auth-utils'
import { Curve, generateSignalPubKey } from '../../Utils/crypto'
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
const until = async (condition: () => boolean) => {
	for (let i = 0; i < 5_000 && !condition(); i++) await nextPass()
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

type Socket = ReturnType<typeof makeWASocket>

/** what the socket does with the members of a group; the public type doesn't have the second parameter */
const learnMembers = ({ learnLIDMappings }: Socket, pairs: LIDMapping[], memberLists: 'urgent' | 'normal' = 'normal') =>
	(learnLIDMappings as (pairs: LIDMapping[], options: { memberLists: string }) => Promise<void>)(pairs, { memberLists })

const gate = () => {
	let open!: () => void
	const opened = new Promise<void>(resolve => (open = resolve))
	return { open, opened }
}

describe('saving the pairs of member lists', () => {
	const clients: { destroy(): Promise<void> }[] = []

	afterEach(async () => {
		jest.restoreAllMocks()
		await Promise.all(clients.splice(0).map(sock => sock.destroy()))
	})

	const makeClient = (account = 0, data: Record<string, Record<string, unknown>> = {}) => {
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
			transactionOpts: { maxCommitRetries: 1, delayBetweenTriesMs: 1 }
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

	it('starts the list of at most one account in each pass, and acks after saving', async () => {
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
				expect(account.saved()).toBe(150)
				waiting.delete(account)
			}
		}

		expect(waiting.size).toBe(0)
		expect(most).toBe(1)
		for (const { saves } of accounts) expect(saves).toEqual([150])
	})

	it('saves a group of any size at once', async () => {
		const { receive, saves, acked } = makeClient()
		await nextPass()
		await receive(added(members(0, 3_000)))
		await until(acked)
		expect(saves).toEqual([3_000])
	})

	it('does not make others wait for a store that hangs or fails', async () => {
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

	it('drops the lists that wait when the connection closes, and saves them when they come again', async () => {
		const [busy, closing] = [0, 1].map(i => makeClient(i))
		await nextPass()
		// takes the start of this pass
		const first = learnMembers(busy!.sock, members(0, 10))
		const list = learnMembers(closing!.sock, members(1, 256))
		const closed = closing!.sock.disconnect()
		await expect(list).rejects.toMatchObject({ output: { statusCode: 428 } })
		await Promise.all([first, closed])
		for (let i = 0; i < 20; i++) await nextPass()
		expect(busy!.saved()).toBe(10)
		expect(closing!.saves).toEqual([])
		await expect(learnMembers(closing!.sock, members(1, 256))).rejects.toMatchObject({
			output: { statusCode: 428 }
		})

		void closing!.sock.connect().catch(() => {})
		await nextPass()
		await closing!.receive(added(members(1, 256)))
		await until(closing!.acked)
		expect(closing!.saved()).toBe(256)
	})

	it('does not ack a notification whose list still waited when the connection closed', async () => {
		const [busy, closing] = [0, 1].map(i => makeClient(i))
		await nextPass()
		const lists = Array.from({ length: 50 }, (_, i) => learnMembers(busy!.sock, members(10 + i, 10)))
		await closing!.receive(added(members(1, 256)))
		await nextPass()
		await closing!.sock.disconnect()
		await Promise.all(lists)
		for (let i = 0; i < 50; i++) await nextPass()
		expect(closing!.saves).toEqual([])
		expect(closing!.acked()).toBe(false)
	})

	describe('a pair that is newer than a list that waits', () => {
		const old = pair(111, 901)
		const fresh = pair(111, 902)

		it.each([
			['a message brings', false, false],
			['the store saves for someone else', true, false],
			['a repository saves that only passes on what it knows', true, true]
		])('stays when %s it', async (_, direct, subclass) => {
			const { sock, lidOf } = makeClient()
			const { lidMapping } = sock.signalRepository
			if (subclass) {
				const store = lidMapping.storeLIDPNMappings.bind(lidMapping)
				lidMapping.storeLIDPNMappings = (pairs, options) => store(pairs, { emit: options?.emit })
			}

			const lists = [learnMembers(sock, members(0, 10)), learnMembers(sock, [...members(1, 10), old])]
			await (direct ? lidMapping.storeLIDPNMappings([fresh]) : sock.learnLIDMappings([fresh]))
			await Promise.all(lists)
			expect(lidOf(old.pn)).toBe('902')
			expect(lidOf(members(1, 1)[0]!.pn)).toBeDefined()
		})

		it('stays when a list that came later is saved first', async () => {
			const { sock, lidOf } = makeClient()
			const events: LIDMapping[] = []
			sock.ev.on('lid-mapping.update', update => events.push(update))
			await Promise.all([
				learnMembers(sock, members(0, 10)),
				learnMembers(sock, [old, pair(113, 903)]),
				learnMembers(sock, [fresh], 'urgent')
			])
			expect(lidOf(old.pn)).toBe('902')
			expect(lidOf(pair(113, 903).pn)).toBe('903')
			expect(events.filter(({ pn }) => pn === old.pn)).toEqual([fresh])
		})

		it('does not lose against what an earlier list saves', async () => {
			const { sock, store, lidOf } = makeClient()
			const saving = gate()
			store.beforeSave = () => saving.opened
			const earlier = learnMembers(sock, [old])
			const lists = [learnMembers(sock, members(0, 10)), learnMembers(sock, [fresh])]
			saving.open()
			await Promise.all([earlier, ...lists])
			expect(lidOf(old.pn)).toBe('902')
		})

		it('leaves the session where it is if it can not be saved', async () => {
			const { sock, store, lidOf } = makeClient()
			const migrate = jest.spyOn(sock.signalRepository, 'migrateSession')
			jest.spyOn(sock.signalRepository, 'pnsWithSession').mockResolvedValue([old.pn])
			store.beforeSave = async pairs => {
				if (pairs['111'] === '902') throw new Error('store is down')
			}

			const lists = [learnMembers(sock, members(0, 10)), learnMembers(sock, [old])]
			await expect(sock.learnLIDMappings([fresh])).rejects.toThrow('store is down')
			await Promise.all(lists)
			expect(lidOf(old.pn)).toBeUndefined()
			expect(migrate).not.toHaveBeenCalledWith(old.pn, old.lid)
		})
	})

	it('keeps the last pair of two sockets that share a store', async () => {
		const first = makeClient()
		const second = makeClient(0, first.data)
		let newer: Promise<void> | undefined
		first.sock.ev.on('lid-mapping.update', () => {
			newer ??= second.sock.signalRepository.lidMapping.storeLIDPNMappings([pair(111, 902)])
		})
		await learnMembers(first.sock, [...members(0, 100), pair(111, 901)])
		await newer
		expect(first.lidOf(pair(111, 0).pn)).toBe('902')
	})

	it('does not wait for its turn inside a transaction', async () => {
		const { sock, lidOf } = makeClient()
		const { keys } = sock.authState
		const others = Array.from({ length: 5 }, (_, i) => learnMembers(sock, members(i, 10)))
		// the others and the message need the lock that this holds
		await keys.transaction(async () => {
			const message = sock.signalRepository.lidMapping.storeLIDPNMappings([pair(112, 903)])
			await learnMembers(sock, [pair(111, 901)], 'urgent')
			await message
		}, 'lid-mapping')
		await Promise.all(others)
		expect([lidOf(pair(111, 0).pn), lidOf(pair(112, 0).pn)]).toEqual(['901', '903'])
	})

	it('moves the sessions of 256 members at once', async () => {
		const { sock, data, receive, acked, lidOf } = makeClient()
		await nextPass()
		const pairs = members(0, 256)
		const contact = initAuthCreds()
		// it would ask the server for the LID, and nobody answers here
		jest.spyOn(sock.signalRepository.lidMapping, 'getLIDForPN').mockResolvedValueOnce(null)
		await sock.signalRepository.injectE2ESession({
			jid: pairs[0]!.pn,
			session: {
				registrationId: contact.registrationId,
				identityKey: generateSignalPubKey(contact.signedIdentityKey.public),
				preKey: { keyId: 1, publicKey: generateSignalPubKey(Curve.generateKeyPair().public) },
				signedPreKey: {
					keyId: contact.signedPreKey.keyId,
					publicKey: generateSignalPubKey(contact.signedPreKey.keyPair.public),
					signature: contact.signedPreKey.signature
				}
			} as never
		})
		const user = (jid: string) => jid.split('@')[0]!
		const session = data.session![`${user(pairs[0]!.pn)}.0`]
		for (const { pn } of pairs) data.session![`${user(pn)}.0`] = session
		await receive(added(pairs))
		await until(acked)
		for (const { pn, lid } of pairs) {
			expect(lidOf(pn)).toBe(user(lid))
			expect(data.session![`${user(pn)}.0`]).toBeUndefined()
			expect(data.session![`${user(lid)}_1.0`]).toBeDefined()
		}
	})

	describe('the groups of a login', () => {
		const fetchGroups = async (sizes: number[], failing?: number) => {
			const client = makeClient()
			const { sent, store, receive } = client
			const groups = sizes.map((size, i) => members(i, size))
			store.beforeSave = async pairs => {
				if (failing !== undefined && groups[failing]![0]!.pn.split('@')[0]! in pairs) throw new Error('store is down')
			}

			await nextPass()
			await receive({
				tag: 'ib',
				attrs: { from: 's.whatsapp.net' },
				content: [{ tag: 'dirty', attrs: { type: 'groups' } }]
			})
			const request = () => sent.find(({ attrs }) => attrs.xmlns === 'w:g2')
			await until(() => !!request())
			await receive({
				tag: 'iq',
				attrs: { type: 'result', id: request()!.attrs.id!, from: '@g.us' },
				content: [
					{
						tag: 'groups',
						attrs: {},
						content: groups.map((pairs, i) => ({
							tag: 'group',
							attrs: { id: `12036300000000000${i}`, creation: '1700000000', subject: 'Group' },
							content: participants(pairs)
						}))
					}
				]
			})
			const cleared = () => sent.some(({ attrs }) => attrs.xmlns === 'urn:xmpp:whatsapp:dirty')
			return { ...client, cleared }
		}

		it('are saved together up to 256 members, never in parts, before the mark is cleared', async () => {
			const { saves, saved, cleared } = await fetchGroups([100, 100, 100, 2_000, 10])
			await until(() => saves.length > 0)
			expect(cleared()).toBe(false)
			await until(cleared)
			expect(saves).toEqual([200, 100, 2_000, 10])
			expect(saved()).toBe(2_310)
		})

		it('are fetched again next time if one of them could not be saved', async () => {
			const { saves, cleared } = await fetchGroups([1_000, 900, 1_000], 1)
			await until(() => saves.length === 2)
			for (let i = 0; i < 50; i++) await nextPass()
			expect(saves).toEqual([1_000, 1_000])
			expect(cleared()).toBe(false)
		})

		it('are fetched again next time if the connection closes before all are saved', async () => {
			const { sock, saves, cleared } = await fetchGroups([1_000, 1_000, 1_000])
			await until(() => saves.length === 1)
			await sock.disconnect()
			for (let i = 0; i < 50; i++) await nextPass()
			expect(saves.length).toBeLessThan(3)
			expect(cleared()).toBe(false)
		})
	})
})
