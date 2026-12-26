import { jest } from '@jest/globals'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { SignalDataSet, SignalKeyStore } from '../../Types'
import type { BinaryNode } from '../../WABinary'

class FakeSocketClient extends AbstractSocketClient {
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
	close() {}
	send(_: Uint8Array | string, cb?: (err?: Error) => void) {
		cb?.()
		return true
	}
}

jest.unstable_mockModule('../../Utils/noise-handler', () => ({
	verifyNoiseCertificateChain: () => {},
	makeNoiseHandler: () => ({ encodeFrame: (data: Uint8Array) => data })
}))
jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { makeLibSignalRepository } = await import('../../Signal/libsignal')
const {
	addTransactionCapability,
	Curve,
	encodeWAMessage,
	generateSignalPubKey,
	initAuthCreds,
	makeCacheableSignalKeyStore,
	unixTimestampSeconds
} = await import('../../Utils')

const PN = '15550000002'
const LID = '200000000000001'
const OTHER_LID = '200000000000009'
const PAIR = { lid: `${LID}@lid`, pn: `${PN}@s.whatsapp.net` }
const ME = '100000000000001:1@lid'
const MY_PHONE = '100000000000001@lid'
const GROUP = '120363000000000000@g.us'

const logger = DEFAULT_CONNECTION_CONFIG.logger.child({})
logger.level = 'silent'
const transactionOpts = { maxCommitRetries: 1, delayBetweenTriesMs: 1 }

/** a store of an app that has only `get` and `set`; `reads` lists the rows it was asked for */
const makeStore = () => {
	const rows = new Map<string, unknown>()
	const reads: string[] = []
	const store = {
		rows,
		reads,
		/** fails the calls it returns an error for */
		/** what every call waits for */
		wait: undefined as (() => Promise<void>) | undefined,
		fail: undefined as ((call: { get?: string; set?: SignalDataSet }) => Error | undefined) | undefined,
		keys: {
			get: async (type: string, ids: string[]) => {
				await store.wait?.()
				const error = store.fail?.({ get: type })
				if (error) throw error
				reads.push(...ids.map(id => `${type} ${id}`))
				return Object.fromEntries(
					ids.filter(id => rows.has(`${type} ${id}`)).map(id => [id, rows.get(`${type} ${id}`)])
				)
			},
			set: async (data: SignalDataSet) => {
				const error = store.fail?.({ set: data })
				if (error) throw error
				for (const [type, records] of Object.entries(data)) {
					for (const [id, value] of Object.entries(records)) {
						if (value === null) rows.delete(`${type} ${id}`)
						else rows.set(`${type} ${id}`, value)
					}
				}
			}
		} as SignalKeyStore
	}
	return store
}

type Store = ReturnType<typeof makeStore>
type Attrs = Record<string, string>

const makeMe = () => ({
	...initAuthCreds(),
	me: { id: '15550000001:1@s.whatsapp.net', lid: ME, name: 'Test User' }
})

/** a session bundle of `creds`, with a one-time key that is saved in `store` */
const makeBundle = async (creds: ReturnType<typeof initAuthCreds>, store: Store, id: number) => {
	const preKey = Curve.generateKeyPair()
	await store.keys.set({ 'pre-key': { [id]: preKey } })
	const { keyId, keyPair, signature } = creds.signedPreKey
	return {
		registrationId: creds.registrationId,
		identityKey: generateSignalPubKey(creds.signedIdentityKey.public),
		preKey: { keyId: id, publicKey: generateSignalPubKey(preKey.public) },
		signedPreKey: { keyId, publicKey: generateSignalPubKey(keyPair.public), signature }
	}
}

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
	jest.restoreAllMocks()
	while (cleanups.length) await cleanups.pop()!()
})

const setup = ({ withCache = true } = {}) => {
	const creds = makeMe()
	const store = makeStore()
	let count = 0

	/** connects with what is stored; again for a restart */
	const start = () => {
		const sock = makeWASocket({
			...DEFAULT_CONNECTION_CONFIG,
			logger,
			auth: { creds, keys: withCache ? makeCacheableSignalKeyStore(store.keys, logger) : store.keys },
			// nobody answers here, so nobody is asked for a LID
			makeSignalRepository: (auth, log, _, onUpdate) => makeLibSignalRepository(auth, log, undefined, onUpdate),
			markOnlineOnConnect: false,
			defaultQueryTimeoutMs: 200,
			transactionOpts
		})
		cleanups.push(() => sock.end(undefined))
		const seen: (string | null | undefined)[] = []
		sock.ev.on('messages.upsert', ({ messages }) => seen.push(...messages.map(({ message }) => message?.conversation)))
		const migrate = jest.spyOn(sock.signalRepository, 'migrateSession')
		const deliver = async (attrs: Attrs, content: BinaryNode[]) => {
			const [handle] = sock.ws.listeners('CB:message')
			if (!handle) throw new Error('Missing message handler')
			const id = `KNOWN-PAIR-${count++}`
			await handle({
				tag: 'message',
				attrs: { id, type: 'text', t: String(unixTimestampSeconds()), ...attrs },
				content
			})
			sock.ev.flush()
		}

		return { sock, repository: sock.signalRepository, seen, migrate, deliver }
	}

	/** another device, which has a session with us that both sides have used */
	const meet = async (jid: string, scope?: 'status', answered = !scope) => {
		const theirCreds = initAuthCreds()
		const theirs = makeLibSignalRepository(
			{ creds: theirCreds, keys: addTransactionCapability(makeStore().keys, logger, transactionOpts) },
			logger
		)
		// like a session from before the pair was known: this repository knows only what is stored now
		const before = makeLibSignalRepository(
			{ creds, keys: addTransactionCapability(store.keys, logger, transactionOpts) },
			logger
		)
		await theirs.injectE2ESession({ jid: ME, session: await makeBundle(creds, store, ++count) })
		const hello = await theirs.encryptMessage({ jid: ME, data: encodeWAMessage({ conversation: 'hello' }) })
		await before.decryptMessage({ jid, sessionScope: scope, ...hello })
		if (answered)
			await theirs.decryptMessage({ jid: ME, ...(await before.encryptMessage({ jid, data: Buffer.from('hi') })) })
		theirs.close?.()
		before.close?.()
		return {
			enc: async (text: string, message = {}): Promise<BinaryNode[]> => {
				const data = encodeWAMessage({ conversation: text, ...message })
				const { type, ciphertext } = await theirs.encryptMessage({ jid: ME, data })
				return [{ tag: 'enc', attrs: { v: '2', type }, content: ciphertext }]
			},
			groupEnc: async (text: string) => {
				const data = encodeWAMessage({ conversation: text })
				const { ciphertext, senderKeyDistributionMessage } = await theirs.encryptGroupMessage({
					group: GROUP,
					meId: jid,
					data
				})
				const node: BinaryNode = { tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: ciphertext }
				return {
					node,
					senderKey: {
						senderKeyDistributionMessage: {
							groupId: GROUP,
							axolotlSenderKeyDistributionMessage: senderKeyDistributionMessage
						}
					}
				}
			},
			read: async (message: { type: 'pkmsg' | 'msg'; ciphertext: Uint8Array }) =>
				Buffer.from(await theirs.decryptMessage({ jid: ME, ...message })).toString()
		}
	}

	const savePair = async () => store.keys.set({ 'lid-mapping': { [PN]: LID, [`${LID}_reverse`]: PN } })
	return { creds, store, start, meet, savePair }
}

/** every way a contact with a phone number and a LID can be the sender of a message, but for the phone by LID */
const senders: [string, string, Attrs][] = [
	['a chat by LID, from a linked device', ':5', { from: `${LID}:5@lid`, sender_pn: PAIR.pn }],
	['a chat by number, from the phone', '', { from: PAIR.pn, sender_lid: PAIR.lid }],
	['a chat by number, from a linked device', ':5', { from: `${PN}:5@s.whatsapp.net`, sender_lid: PAIR.lid }],
	[
		'a group by LID, from a linked device',
		':5',
		{ from: GROUP, participant: `${LID}:5@lid`, participant_pn: PAIR.pn, addressing_mode: 'lid' }
	],
	[
		'a group by number, from the phone',
		'',
		{ from: GROUP, participant: PAIR.pn, participant_lid: PAIR.lid, addressing_mode: 'pn' }
	]
]
const phoneByLid: Attrs = { from: PAIR.lid, sender_pn: PAIR.pn }
const deviceByLid = senders[0]![2]
const phoneByNumber = senders[1]![2]
const linkedByNumber = senders[2]![2]
const atPn = (device: string) => `${PN}${device}@s.whatsapp.net`
const atLid = (device: string) => `${LID}${device}@lid`
const sessionRow = (user: string, device = '') => `session ${user}.${device.slice(1) || '0'}`

describe('messages of a contact whose LID is known', () => {
	it.each(senders)('look for sessions to move only once: %s', async (_, device, attrs) => {
		const { store, start, meet, savePair } = setup()
		await savePair()
		const contact = await meet(atLid(device))
		const { seen, migrate, deliver } = start()
		await deliver(attrs, await contact.enc('first'))
		expect(migrate).toHaveBeenCalledTimes(1)

		store.reads.length = 0
		await deliver(attrs, await contact.enc('second'))
		await deliver(attrs, await contact.enc('third'))
		expect(seen).toEqual(['first', 'second', 'third'])
		expect(store.reads).toEqual([])
		expect(migrate).toHaveBeenCalledTimes(1)
	})

	it.each(senders.filter(([, , { from }]) => from === GROUP))(
		'read nothing when only the group key is used: %s',
		async (_, device, attrs) => {
			const { store, start, meet, savePair } = setup({ withCache: false })
			await savePair()
			const contact = await meet(atLid(device))
			const { seen, migrate, deliver } = start()
			const { node, senderKey } = await contact.groupEnc('first')
			await deliver(attrs, [...(await contact.enc('', senderKey)), node])

			store.reads.length = 0
			await deliver(attrs, [(await contact.groupEnc('second')).node])
			expect(seen.at(-1)).toBe('second')
			expect(store.reads.filter(row => !row.startsWith('sender-key'))).toEqual([])
			expect(migrate).toHaveBeenCalledTimes(1)
		}
	)

	it('read nothing of the recipient for what our phone sends them', async () => {
		const { store, start, meet, savePair } = setup({ withCache: false })
		await savePair()
		const phone = await meet(MY_PHONE)
		const { migrate, deliver } = start()
		const attrs = { from: MY_PHONE, recipient: PAIR.pn, peer_recipient_lid: PAIR.lid }
		const message = { deviceSentMessage: { destinationJid: PAIR.pn, message: { conversation: 'from me' } } }
		await deliver(attrs, await phone.enc('', message))
		const moves = migrate.mock.calls.length

		store.reads.length = 0
		await deliver(attrs, await phone.enc('', message))
		expect(store.reads.filter(row => row.includes(PN) || row.includes(LID))).toEqual([])
		expect(migrate).toHaveBeenCalledTimes(moves)
	})

	it.each(senders)("move the sessions of all the contact's devices with the first: %s", async (_, device, attrs) => {
		const { store, start, meet, savePair } = setup()
		const other = device ? '' : ':5'
		const [sender, otherDevice] = [await meet(atPn(device)), await meet(atPn(other))]
		await store.keys.set({ 'device-list': { [PN]: ['0', '5'] } })
		await savePair()
		const { repository, seen, deliver } = start()
		await deliver(attrs, await sender.enc('first'))
		expect(seen).toEqual(['first'])
		expect(store.rows.has(sessionRow(PN))).toBe(false)
		expect(store.rows.has(sessionRow(PN, ':5'))).toBe(false)

		// a send goes on with the session of the other device, without asking for new keys
		expect(await repository.validateSession(atLid(other))).toEqual({ exists: true })
		const reply = await repository.encryptMessage({ jid: atLid(other), data: Buffer.from('reply') })
		expect(await otherDevice.read(reply)).toBe('reply')
	})

	it('from a linked device move the session of the phone, which then writes by LID', async () => {
		const { start, meet, savePair } = setup()
		const [phone, linked] = [await meet(atPn('')), await meet(atLid(':5'))]
		await savePair()
		const { seen, deliver } = start()
		await deliver(deviceByLid, await linked.enc('linked'))
		await deliver(phoneByLid, await phone.enc('phone'))
		expect(seen).toEqual(['linked', 'phone'])
	})

	it.each([true, false])('move a session that appears at the number later (key cache: %s)', async withCache => {
		const { store, start, meet, savePair } = setup({ withCache })
		await savePair()
		const phone = await meet(atLid(''))
		const { seen, migrate, deliver } = start()
		await deliver(linkedByNumber, await (await meet(atLid(':5'))).enc('first'))
		await deliver(phoneByNumber, await phone.enc('second'))
		expect(migrate).toHaveBeenCalledTimes(2)

		// as another process does that didn't know the pair yet
		store.rows.delete(`lid-mapping ${PN}`)
		const linked = await meet(atPn(':7'))
		await savePair()
		store.rows.set(`device-list ${PN}`, ['0', '7'])
		expect(store.rows.has(sessionRow(PN, ':7'))).toBe(true)
		const attrs = { from: atLid(':7'), sender_pn: PAIR.pn }
		await deliver(attrs, await linked.enc('third'))
		await deliver(attrs, await linked.enc('fourth'))
		expect(seen).toEqual(['first', 'second', 'third', 'fourth'])
		expect(migrate).toHaveBeenCalledTimes(3)
		expect(store.rows.has(sessionRow(PN, ':7'))).toBe(false)
	})

	it('move a session that appears at the number later and was never answered', async () => {
		const { store, start, meet, savePair } = setup({ withCache: false })
		await savePair()
		const before = await meet(atLid(''))
		const { seen, deliver } = start()
		await deliver(phoneByNumber, await before.enc('first'))

		// as another process does that didn't know the pair yet
		store.rows.delete(sessionRow(`${LID}_1`))
		store.rows.delete(`identity-key ${LID}_1.0`)
		store.rows.delete(`lid-mapping ${PN}`)
		const contact = await meet(atPn(''), undefined, false)
		await savePair()
		await deliver(phoneByNumber, await contact.enc('second'))
		await deliver(phoneByNumber, await contact.enc('third'))
		expect(seen).toEqual(['first', 'second', 'third'])
		expect(store.rows.has(sessionRow(PN))).toBe(false)
	})

	it('move a session that appears at the number later for messages of two chats at once', async () => {
		const { store, start, meet, savePair } = setup({ withCache: false })
		await savePair()
		const before = await meet(atLid(''))
		const { seen, deliver } = start()
		await deliver(phoneByNumber, await before.enc('first'))

		// as another process does that didn't know the pair yet
		store.rows.delete(sessionRow(`${LID}_1`))
		store.rows.delete(`lid-mapping ${PN}`)
		const contact = await meet(atPn(''))
		await savePair()
		const inGroup = senders.at(-1)![2]
		const messages = [await contact.enc('chat'), await contact.enc('group')]
		store.wait = () => new Promise(resolve => setTimeout(resolve, 2))
		await Promise.all([deliver(phoneByNumber, messages[0]!), deliver(inGroup, messages[1]!)])
		expect(seen.sort()).toEqual(['chat', 'first', 'group'])
	})

	it('read each row once without a key cache', async () => {
		const { store, start, meet, savePair } = setup({ withCache: false })
		await savePair()
		const contact = await meet(atLid(''))
		const { seen, deliver } = start()
		await deliver(phoneByNumber, await contact.enc('first'))
		for (const attrs of [phoneByNumber, phoneByLid]) {
			store.reads.length = 0
			await deliver(attrs, await contact.enc('next'))
			expect(store.reads.sort()).toEqual([`identity-key ${LID}_1.0`, sessionRow(`${LID}_1`)])
		}

		expect(seen).toEqual(['first', 'next', 'next'])
	})

	it.each([
		['number', phoneByNumber],
		['LID', phoneByLid]
	])('move a session of the phone that appears after a message of a linked device, by %s', async (_, attrs) => {
		const { store, start, meet, savePair } = setup()
		await savePair()
		const linked = await meet(atLid(':5'))
		const { migrate, seen, deliver } = start()
		await deliver(deviceByLid, await linked.enc('first'))

		// as another process does that didn't know the pair yet
		store.rows.delete(`lid-mapping ${PN}`)
		const phone = await meet(atPn(''))
		await savePair()
		await deliver(deviceByLid, await linked.enc('second'))
		await deliver(attrs, await phone.enc('third'))
		await deliver(attrs, await phone.enc('fourth'))
		expect(seen).toEqual(['first', 'second', 'third', 'fourth'])
		expect(migrate).toHaveBeenCalledTimes(2)
	})

	it('leave a session alone that the message of another device would not have moved', async () => {
		const { store, start, meet, savePair } = setup()
		await savePair()
		await store.keys.set({ 'device-list': { [PN]: ['0'] } })
		const phone = await meet(atLid(''))
		const { deliver } = start()
		for (const text of ['first', 'second']) await deliver(phoneByNumber, await phone.enc(text))

		store.rows.delete(`lid-mapping ${PN}`)
		const linked = await meet(atPn(':5'))
		await savePair()
		await deliver({ from: atLid(':5') }, await linked.enc('third'))
		expect(store.rows.has(sessionRow(PN, ':5'))).toBe(true)
	})

	it('read a missing session row only once more, until there is a session again', async () => {
		const { store, start, meet, savePair } = setup({ withCache: false })
		await savePair()
		const lost = await meet(atLid(''))
		const { migrate, seen, deliver } = start()
		await deliver(phoneByNumber, await lost.enc('first'))
		store.rows.delete(sessionRow(`${LID}_1`))

		const counts: number[] = []
		for (let i = 0; i < 3; i++) {
			store.reads.length = 0
			await deliver(phoneByNumber, await lost.enc('unreadable'))
			counts.push(store.reads.length)
		}

		expect(counts).toEqual([counts[1]! + 1, counts[1], counts[1]])
		expect(migrate).toHaveBeenCalledTimes(4)

		const back = await meet(atLid(''))
		await deliver(phoneByNumber, await back.enc('second'))
		expect(migrate).toHaveBeenCalledTimes(5)
		await deliver(phoneByNumber, await back.enc('third'))
		expect(migrate).toHaveBeenCalledTimes(5)
		expect(seen.filter(text => text !== undefined)).toEqual(['first', 'second', 'third'])
	})

	it('look again when the mapping changed without an event', async () => {
		const { start, meet, savePair } = setup()
		await savePair()
		const contact = await meet(atLid(''))
		const { repository, migrate, deliver } = start()
		await deliver(phoneByNumber, await contact.enc('first'))
		await repository.lidMapping.storeLIDPNMappings([{ lid: `${OTHER_LID}@lid`, pn: PAIR.pn }], { emit: false })
		await deliver(phoneByNumber, await contact.enc('second'))
		expect(migrate).toHaveBeenCalledTimes(2)
	})

	it('leave a session alone that belongs to another LID by now', async () => {
		const { store, start, meet, savePair } = setup({ withCache: false })
		await savePair()
		const contact = await meet(atLid(''))
		const { repository, deliver } = start()
		await deliver(phoneByNumber, await contact.enc('first'))
		await deliver(phoneByNumber, await contact.enc('second'))
		await repository.lidMapping.storeLIDPNMappings([{ lid: `${OTHER_LID}@lid`, pn: PAIR.pn }], { emit: false })

		// another process saves a session of the number's new owner
		const session = store.rows.get(sessionRow(`${LID}_1`))!
		store.rows.delete(sessionRow(`${LID}_1`))
		store.rows.set(sessionRow(PN), session)
		await deliver({ from: PAIR.lid }, await contact.enc('third'))
		expect(store.rows.get(sessionRow(PN))).toBe(session)
	})

	it('are not looked for with every message in a chat because a status has no session', async () => {
		const { start, meet, savePair } = setup()
		await savePair()
		const contact = await meet(atLid(''))
		const { migrate, seen, deliver } = start()
		await deliver(phoneByNumber, await contact.enc('first'))
		const status = { from: 'status@broadcast', participant: PAIR.pn, participant_lid: PAIR.lid }
		const meta: BinaryNode = { tag: 'meta', attrs: { session_scope: 'status' } }
		for (let i = 0; i < 2; i++) await deliver(status, [...(await contact.enc('unreadable')), meta])
		const { length } = migrate.mock.calls
		await deliver(phoneByNumber, await contact.enc('second'))
		await deliver(phoneByNumber, await contact.enc('third'))
		expect(migrate).toHaveBeenCalledTimes(length)
		expect(seen.filter(text => text !== undefined)).toEqual(['first', 'second', 'third'])
	})

	it('look for sessions to move again after a restart', async () => {
		const { store, start, meet, savePair } = setup()
		const contact = await meet(atPn(''))
		await savePair()
		const first = start()
		first.migrate.mockRejectedValueOnce(new Error('stopped'))
		await first.deliver(phoneByNumber, await contact.enc('first'))
		expect(store.rows.has(sessionRow(PN))).toBe(true)

		const { seen, migrate, deliver } = start()
		await deliver(phoneByNumber, await contact.enc('second'))
		await deliver(phoneByNumber, await contact.enc('third'))
		expect(seen).toEqual(['second', 'third'])
		expect(migrate).toHaveBeenCalledTimes(1)
	})

	it.each(['session', 'lid-mapping'] as const)('look again when saving the %s failed', async type => {
		const { store, start, meet, savePair } = setup()
		const contact = await meet(atPn(''))
		if (type === 'session') await savePair()
		const { seen, migrate, deliver } = start()
		store.fail = ({ set }) => (set?.[type] ? new Error('disk full') : undefined)
		await deliver(phoneByNumber, await contact.enc('first'))
		store.fail = undefined
		await deliver(phoneByNumber, await contact.enc('second'))
		expect(store.rows.has(sessionRow(PN))).toBe(false)
		const moves = migrate.mock.calls.length
		await deliver(phoneByNumber, await contact.enc('third'))
		expect(seen).toEqual(['second', 'third'])
		expect(migrate).toHaveBeenCalledTimes(moves)
		expect(store.rows.get(`lid-mapping ${LID}_reverse`)).toBe(PN)
	})

	it('look again when the store cannot tell whether the LID has a session', async () => {
		const { store, start, meet, savePair } = setup({ withCache: false })
		await savePair()
		const contact = await meet(atLid(''))
		const { seen, migrate, deliver } = start()
		await deliver(phoneByNumber, await contact.enc('first'))
		let failures = 1
		store.fail = ({ get }) => (get === 'session' && failures-- > 0 ? new Error('busy') : undefined)
		await deliver(phoneByNumber, await contact.enc('second'))
		expect(seen).toEqual(['first', 'second'])
		expect(migrate).toHaveBeenCalledTimes(2)
	})

	it('look for sessions to move once when several arrive together', async () => {
		const { start, meet, savePair } = setup()
		const contact = await meet(atPn(''))
		await savePair()
		const { seen, migrate, deliver } = start()
		const messages = [await contact.enc('first'), await contact.enc('second'), await contact.enc('third')]
		await Promise.all(messages.map(enc => deliver(phoneByNumber, enc)))
		expect(seen).toEqual(['first', 'second', 'third'])
		expect(migrate).toHaveBeenCalledTimes(1)
	})

	it('look again when the mapping changes, and when it changes back', async () => {
		const { start, meet, savePair } = setup()
		await savePair()
		const lids = [PAIR.lid, `${OTHER_LID}@lid`]
		const contacts = [await meet(lids[0]!), await meet(lids[1]!)]
		const { repository, migrate, deliver } = start()
		for (const i of [0, 1, 2]) {
			const [lid, contact] = [lids[i % 2]!, contacts[i % 2]!]
			const attrs = { from: PAIR.pn, sender_lid: lid }
			await deliver(attrs, await contact.enc('first'))
			await deliver(attrs, await contact.enc('second'))
			expect(migrate.mock.calls.filter(call => call[1] === lid)).toHaveLength(i === 2 ? 2 : 1)
			expect(await repository.lidMapping.getLIDForPN(PAIR.pn)).toBe(lid)
		}
	})

	describe('in a status', () => {
		const attrs = { from: 'status@broadcast', participant: atPn(':5'), participant_lid: PAIR.lid }
		const meta: BinaryNode = { tag: 'meta', attrs: { session_scope: 'status' } }

		it('move the status session', async () => {
			const { store, start, meet, savePair } = setup()
			const contact = await meet(atPn(':5'), 'status')
			await savePair()
			const { seen, deliver } = start()
			await deliver(attrs, [...(await contact.enc('status')), meta])
			expect(seen).toEqual(['status'])
			expect(store.rows.has(`${sessionRow(PN, ':5')}_status`)).toBe(false)
			expect(store.rows.has(`${sessionRow(`${LID}_1`, ':5')}_status`)).toBe(true)
		})

		it('look again when only the chat has a session at the LID', async () => {
			const { start, meet, savePair } = setup()
			await savePair()
			const contact = await meet(atLid(':5'))
			const { migrate, deliver } = start()
			await deliver(linkedByNumber, await contact.enc('chat'))
			await deliver(attrs, await contact.enc('with the chat session'))
			expect(migrate).toHaveBeenCalledTimes(1)
			await deliver(attrs, [...(await contact.enc('with a status session')), meta])
			expect(migrate).toHaveBeenCalledTimes(2)
		})
	})
})
