import { afterEach, describe, expect, it, jest } from '@jest/globals'
import P from 'pino'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type {
	AuthenticationCreds,
	LIDMapping,
	SignalDataSet,
	SignalDataTypeMap,
	SignalKeyStore,
	WAMessage
} from '../../Types'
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

jest.unstable_mockModule('../../Utils/noise-handler', () => ({
	verifyNoiseCertificateChain: () => {},
	makeNoiseHandler: () => ({
		encodeFrame: (data: Uint8Array) => data,
		encrypt: (data: Uint8Array) => data,
		processHandshake: async () => new Uint8Array(),
		finishInit: async () => {},
		decodeFrame: async (data: Uint8Array, onFrame: (frame: BinaryNode) => void) => {
			const frame = await decodeBinaryNode(Buffer.from(data))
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
const { makeLibSignalRepository } = await import('../../Signal/libsignal')
const { addTransactionCapability } = await import('../../Utils/auth-utils')
const { generateSignalPubKey } = await import('../../Utils/crypto')
const { encodeWAMessage } = await import('../../Utils/generics')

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

const memoryKeys = (data: Record<string, Record<string, unknown>>): SignalKeyStore => ({
	get: async (type, ids) => {
		const found: { [id: string]: SignalDataTypeMap[typeof type] } = {}
		for (const id of ids) {
			const value = data[type]?.[id]
			if (value !== undefined) found[id] = value as SignalDataTypeMap[typeof type]
		}

		return found
	},
	set: async (update: SignalDataSet) => {
		for (const [type, records] of Object.entries(update)) {
			data[type] ??= {}
			for (const [id, value] of Object.entries(records)) {
				if (value === null) delete data[type][id]
				else data[type][id] = value
			}
		}
	}
})

const bundle = ({ registrationId, signedIdentityKey, signedPreKey }: AuthenticationCreds) => ({
	registrationId,
	identityKey: generateSignalPubKey(signedIdentityKey.public),
	signedPreKey: {
		keyId: signedPreKey.keyId,
		publicKey: generateSignalPubKey(signedPreKey.keyPair.public),
		signature: signedPreKey.signature
	}
})

/** Someone who has a session with an account, set up by a message in each direction. The account doesn't know the pair. */
const makePeer = async (jid: string, { authState, signalRepository }: ReturnType<typeof makeWASocket>) => {
	const logger = P({ level: 'silent' })
	const keys = addTransactionCapability(memoryKeys({}), logger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
	const peer = makeLibSignalRepository({ creds: initAuthCreds(), keys }, logger)
	const me = authState.creds.me!.id
	await peer.injectE2ESession({ jid: me, session: bundle(authState.creds) })
	const data = Buffer.from('hi')
	const lookup = jest.spyOn(signalRepository.lidMapping, 'getLIDForPN').mockResolvedValue(null)
	await signalRepository.decryptMessage({ jid, ...(await peer.encryptMessage({ jid: me, data })) })
	await peer.decryptMessage({ jid: me, ...(await signalRepository.encryptMessage({ jid, data })) })
	lookup.mockRestore()
	return {
		/** what they write to the group, encrypted with that session */
		write: async (conversation: string, attrs: BinaryNode['attrs']): Promise<BinaryNode> => {
			const { type, ciphertext } = await peer.encryptMessage({ jid: me, data: encodeWAMessage({ conversation }) })
			// can only be read with the session, a `pkmsg` would start another one
			expect(type).toBe('msg')
			return {
				tag: 'message',
				attrs: { id: 'm1', from: GROUP, type: 'text', t: '1700000001', ...attrs },
				content: [{ tag: 'enc', attrs: { type, v: '2' }, content: ciphertext }]
			}
		}
	}
}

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
			beforeSave: undefined as ((pairs: Record<string, unknown>) => Promise<unknown> | void) | undefined,
			/** whether a save has begun */
			saving: false
		}
		const memory = memoryKeys(data)
		const keys: SignalKeyStore = {
			...memory,
			set: async (update: SignalDataSet) => {
				if (update['lid-mapping']) {
					store.saving = true
					await store.beforeSave?.(update['lid-mapping'])
					saves.push(Object.keys(update['lid-mapping']).length / 2)
				}

				await memory.set(update)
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
		const got: WAMessage[] = []
		sock.ev.on('messages.upsert', ({ messages }) => got.push(...messages))
		return {
			sock,
			data,
			store,
			saves,
			saved: () => Object.keys(data['lid-mapping'] ?? {}).filter(id => !id.endsWith('_reverse')).length,
			lidOf: (pn: string) => data['lid-mapping']?.[pn.split('@')[0]!],
			receive: async (node: BinaryNode) => void ws.emit('message', await encodeBinaryNode(node)),
			acked: (id = 'gp2-1') => ws.sent.some(({ tag, attrs }) => tag === 'ack' && attrs.id === id),
			/** the messages the app has got */
			messages: () => {
				sock.ev.flush()
				return got
			},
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
		// what takes 5 ms each fits into 50 ms
		expect(most).toBeLessThanOrEqual(11)
	})

	it('with thousands of members are saved in parts', async () => {
		const { receive, saves, acked } = makeClient()
		await nextPass()
		await receive(added(members(1, 3_000)))
		await until(acked)
		expect(saves).toEqual([1_024, 1_024, 952])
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

	// what came while we were offline is handled one after the other
	it.each<BinaryNode['attrs']>([{}, { offline: '1' }])(
		'that are slow to save hold up neither the next notification nor a message, %j',
		async attrs => {
			const { sock, store, receive, acked, messages } = makeClient()
			const [other] = members(2, 1)
			const peer = await makePeer(other!.lid, sock)
			const saving = gate()
			await nextPass()
			store.beforeSave = () => saving.opened
			await receive(added(members(1, 100), attrs))
			await until(() => store.saving)
			await receive({
				...added([]),
				attrs: { id: 'gp2-2', from: GROUP, type: 'w:gp2', t: '1700000001', ...attrs },
				content: [{ tag: 'announcement', attrs: {} }]
			})
			await receive(await peer.write('hello', { participant: other!.lid, addressing_mode: 'lid', ...attrs }))
			await until(() => acked('gp2-2') && messages().some(({ message }) => message?.conversation === 'hello'))
			expect(acked()).toBe(false)
			saving.open()
			await until(acked)
		}
	)

	it('that are slow to save do not hold up a message from a member who was known before', async () => {
		const list = members(1, 100)
		const member = list[7]!
		const { sock, store, receive, acked, messages } = makeClient()
		const peer = await makePeer(member.lid, sock)
		await sock.learnLIDMappings([member])
		store.saving = false
		const saving = gate()
		store.beforeSave = () => saving.opened
		await nextPass()
		await receive(added(list))
		await until(() => store.saving)
		await receive(await peer.write('hello', { participant: member.lid, addressing_mode: 'lid' }))
		await until(() => messages().some(({ message }) => message?.conversation === 'hello'))
		expect(acked()).toBe(false)
		saving.open()
		await until(acked)
	})

	it('are saved if the app moves sessions itself and looks up the pairs that are being saved', async () => {
		const list = members(1, 256)
		const { sock, receive, acked, saved } = makeClient()
		const { signalRepository } = sock
		const { lidMapping } = signalRepository
		const found: unknown[] = []
		signalRepository.pnsWithSession = async pns => pns
		signalRepository.migrateSession = async (pn, lid) => {
			found.push(await lidMapping.getPNForLID(lid), await lidMapping.getLIDsForPNs([pn], { useUSync: false }))
			return { migrated: 1, skipped: 0, total: 1 }
		}

		await nextPass()
		await keepBusy()
		await receive(added(list))
		await nextPass()
		// somebody needs this one before the list has its turn
		expect(await lidMapping.getPNForLID(list[7]!.lid)).toBe(list[7]!.pn.replace('@', ':0@'))
		expect(acked()).toBe(false)
		await until(acked)
		expect(saved()).toBe(256)
		// each was looked up in both directions before it was saved
		expect(found).toEqual(Array.from({ length: 512 }, () => null))
	})

	it("are in an app's own pair store that knows no turns before the app hears of them, with the sessions moved", async () => {
		const list = members(1, 256)
		const member = list.at(-1)!
		let repository!: ReturnType<typeof makeLibSignalRepository>
		const client = makeClient(
			0,
			{},
			{
				makeSignalRepository: (...args) => {
					repository = makeLibSignalRepository(...args)
					const store = repository.lidMapping
					const own: Partial<typeof store> = {
						storeLIDPNMappings: pairs => store.storeLIDPNMappings(pairs),
						getLIDForPN: pn => store.getLIDForPN(pn),
						getLIDsForPNs: (pns, options) => store.getLIDsForPNs(pns, options),
						getPNForLID: lid => store.getPNForLID(lid),
						getPNsForLIDs: lids => store.getPNsForLIDs(lids),
						close: () => store.close()
					}
					return { ...repository, lidMapping: own as typeof store }
				}
			}
		)
		const { sock, data, store, saves, receive, acked, messages, saved } = client
		const peer = await makePeer(member.pn, { ...sock, signalRepository: repository })
		const savedAtEvent: number[] = []
		sock.ev.on('group-participants.update', () => void savedAtEvent.push(saved()))
		const saving = gate()
		store.beforeSave = () => saving.opened
		await nextPass()
		await keepBusy()
		await receive(added(list))
		await until(() => store.saving)
		for (let i = 0; i < 5; i++) await nextPass()
		sock.ev.flush()
		expect([savedAtEvent, acked()]).toEqual([[], false])
		saving.open()
		await until(acked)
		sock.ev.flush()
		expect(savedAtEvent).toEqual([256])
		// the pair of the moved session comes first, then the rest in one piece
		expect(saves).toEqual([1, 255])
		await receive(await peer.write('hello', { participant: member.lid, addressing_mode: 'lid' }))
		await until(() => messages().some(({ message }) => message?.conversation === 'hello'))
		expect(Object.keys(data.session!)).toEqual([`${member.lid.split('@')[0]}_1.0`])
	})

	it('are not acked if the socket ends before their pairs are saved', async () => {
		const logger = P({ level: 'silent' })
		const failed = jest.spyOn(logger, 'error')
		const { sock, data, receive, acked, saves } = makeClient(0, {}, { logger })
		await nextPass()
		await keepBusy()
		await receive(added(members(1, 256)))
		await nextPass()
		await sock.end(undefined)
		for (let i = 0; i < 50; i++) await nextPass()
		expect([saves, acked()]).toEqual([[], false])
		// nothing went wrong that an app has to look at
		expect(failed).not.toHaveBeenCalled()

		// the server sends it again
		const again = makeClient(0, data)
		await nextPass()
		await again.receive(added(members(1, 256)))
		await until(again.acked)
		expect(again.saved()).toBe(256)
	})

	const listReply = (id: string, pairs: LIDMapping[]): BinaryNode => ({
		tag: 'iq',
		attrs: { type: 'result', id, from: '@g.us' },
		content: [
			{
				tag: 'group',
				attrs: { id: '120363000000000001', creation: '1700000000', subject: 'Group' },
				content: participants(pairs)
			}
		]
	})

	const askedFor = async (sent: BinaryNode[], xmlns: string) => {
		const find = () => sent.find(({ attrs }) => attrs.xmlns === xmlns)
		await until(() => !!find())
		return find()!.attrs.id!
	}

	it('that a call asked for are saved when it returns, also if the socket ends meanwhile', async () => {
		const { sock, store, receive, sent, saved } = makeClient()
		const saving = gate()
		store.beforeSave = () => saving.opened
		await nextPass()
		await keepBusy()
		const metadata = sock.groupMetadata(GROUP)
		await receive(listReply(await askedFor(sent, 'w:g2'), members(1, 300)))
		await until(() => store.saving)
		await sock.end(undefined)
		saving.open()
		expect((await metadata).participants).toHaveLength(300)
		expect(saved()).toBe(300)
	})

	it('that a call asked for are returned even if they can not be saved', async () => {
		const { sock, store, receive, sent, saved } = makeClient()
		store.beforeSave = async () => {
			throw new Error('store is down')
		}

		await nextPass()
		const metadata = sock.groupMetadata(GROUP)
		await receive(listReply(await askedFor(sent, 'w:g2'), members(1, 300)))
		expect((await metadata).participants).toHaveLength(300)
		expect(saved()).toBe(0)
	})

	it('of a login come again if the socket ends before they are saved', async () => {
		const login = async (client: ReturnType<typeof makeClient>) => {
			await client.receive({
				tag: 'ib',
				attrs: { from: 's.whatsapp.net' },
				content: [{ tag: 'dirty', attrs: { type: 'groups' } }]
			})
			const reply = listReply(await askedFor(client.sent, 'w:g2'), members(1, 300))
			await keepBusy()
			await client.receive({ ...reply, content: [{ tag: 'groups', attrs: {}, content: reply.content }] })
			// handled by now, while the pairs still wait
			for (let i = 0; i < 5; i++) await nextPass()
		}

		const isCleaned = ({ sent }: ReturnType<typeof makeClient>) =>
			sent.some(({ attrs }) => attrs.xmlns === 'urn:xmpp:whatsapp:dirty')
		const first = makeClient()
		await nextPass()
		await login(first)
		await first.sock.end(undefined)
		for (let i = 0; i < 50; i++) await nextPass()
		// the server keeps the mark, and says so at the next login
		expect([isCleaned(first), first.saved()]).toEqual([false, 0])

		const again = makeClient(0, first.data)
		await nextPass()
		await login(again)
		await until(() => isCleaned(again))
		expect(again.saved()).toBe(300)
	})

	it('of all groups that an app asked for are not returned if the socket ends before they are saved', async () => {
		const { sock, receive, sent, saved } = makeClient()
		await nextPass()
		await keepBusy()
		const failed = sock.groupFetchAllParticipating().catch((err: Error) => err.message)
		const reply = listReply(await askedFor(sent, 'w:g2'), members(1, 300))
		await receive({ ...reply, content: [{ tag: 'groups', attrs: {}, content: reply.content }] })
		// handled by now, while the pairs still wait
		for (let i = 0; i < 5; i++) await nextPass()
		await sock.end(undefined)
		expect(await failed).toBe('Socket ended before the pairs were saved')
		expect(saved()).toBe(0)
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
		it('is decrypted with the session that moves with the pairs, also if it comes from the last member', async () => {
			const list = members(1, 256)
			const member = list.at(-1)!
			const { sock, data, receive, messages, lidOf, saved } = makeClient()
			const peer = await makePeer(member.pn, sock)
			const [pn, lid] = [member.pn.split('@')[0], member.lid.split('@')[0]]
			expect(Object.keys(data.session!)).toEqual([`${pn}.0`])
			await nextPass()
			await keepBusy()
			await receive(added(list))
			// says nothing about the phone number
			await receive(await peer.write('hello', { participant: member.lid, addressing_mode: 'lid' }))
			await until(() => messages().some(({ key }) => key.id === 'm1'))
			const [message] = messages().filter(({ key }) => key.id === 'm1')
			expect(message!.message?.conversation).toBe('hello')
			expect(message!.messageStubType).toBeFalsy()
			expect(Object.keys(data.session!)).toEqual([`${lid}_1.0`])
			expect(lidOf(member.pn)).toBe(lid)
			// the others still wait for their turn
			expect(saved()).toBeLessThan(256)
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
