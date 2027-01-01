import { jest } from '@jest/globals'
import { EventEmitter } from 'events'
import P from 'pino'
import type { AuthenticationState, SignalDataTypeMap, SignalKeyStoreWithRecordTransaction } from '../../Types'
import type { BinaryNode } from '../../WABinary'

class SyntheticSocket extends EventEmitter {
	sent: Buffer[] = []
	isOpen = true
	isClosed = false
	isClosing = false
	isConnecting = false
	onSent?: () => void
	connect() {
		this.isOpen = true
	}
	async close() {
		this.isOpen = false
	}
	send(bytes: Uint8Array, done?: (error?: Error) => void) {
		this.sent.push(Buffer.from(bytes))
		done?.()
		this.onSent?.()
		return true
	}
}

jest.unstable_mockModule('../../Socket/Client/websocket', () => ({ WebSocketClient: SyntheticSocket }))
const { default: makeWASocket } = await import('../../Socket')
const { DEFAULT_CONNECTION_CONFIG, NOISE_WA_HEADER } = await import('../../Defaults')
const { addTransactionCapability, initAuthCreds, makeCacheableSignalKeyStore } = await import('../../Utils/auth-utils')
const { Curve } = await import('../../Utils/crypto')
const { encodeBigEndian, unpadRandomMax16 } = await import('../../Utils/generics')
const { xmppPreKey, xmppSignedPreKey } = await import('../../Utils/signal')
const { takeHandshakeTurn } = await import('../../Utils/handshake-turns')
const { makeLibSignalRepository } = await import('../../Signal/libsignal')
const { decodeBinaryNode, getBinaryNodeChild, getBinaryNodeChildren } = await import('../../WABinary')
const { proto } = await import('../../../WAProto/index.js')

const logger = P({ level: 'silent' })
const GROUP = '120363000000001@g.us'
const ME = '100000000002:1@lid'
const MY_PHONE = '100000000002@lid'
const FRIEND = '300000000001@lid'
const memberJid = (i: number) => `${200000000000 + i}@lid`
const phoneOf = (jid: string) => jid.replace(/^2(\d+)@lid$/, '5$1@s.whatsapp.net')
const lidOf = (jid: string) => jid.replace(/^5(\d+)@s\.whatsapp\.net$/, '2$1@lid')
const pass = () => new Promise<void>(resolve => setImmediate(resolve))

const makeStore = () => {
	const rows = new Map<string, unknown>()
	const keys: AuthenticationState['keys'] = {
		get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) =>
			Object.fromEntries(ids.filter(id => rows.has(`${type}/${id}`)).map(id => [id, rows.get(`${type}/${id}`)])) as {
				[id: string]: SignalDataTypeMap[T]
			},
		set: async data => {
			for (const [type, entries] of Object.entries(data)) {
				for (const [id, value] of Object.entries(entries)) {
					if (value === null) rows.delete(`${type}/${id}`)
					else rows.set(`${type}/${id}`, value)
				}
			}
		}
	}
	return { rows, keys }
}

/** Someone else's phone, with real encryption */
const makeContact = (jid: string) => {
	const { rows, keys } = makeStore()
	const creds = initAuthCreds()
	const preKey = Curve.generateKeyPair()
	rows.set('pre-key/1', preKey)
	const repository = makeLibSignalRepository(
		{ creds, keys: addTransactionCapability(keys, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 0 }) },
		logger
	)
	const bundle: BinaryNode = {
		tag: 'user',
		attrs: { jid },
		content: [
			{ tag: 'registration', attrs: {}, content: encodeBigEndian(creds.registrationId) },
			{ tag: 'identity', attrs: {}, content: creds.signedIdentityKey.public },
			xmppPreKey(preKey, 1),
			xmppSignedPreKey(creds.signedPreKey)
		]
	}
	return { jid, repository, bundle }
}

type Contact = ReturnType<typeof makeContact>

const MEMBERS = 40
const setup = async (members: Contact[], transactionOpts = { maxCommitRetries: 1, delayBetweenTriesMs: 0 }) => {
	const { rows, keys } = makeStore()
	/** what the app does with its store, and how often it is used after the app closed it */
	const store = { isClosed: false, callsAfterClose: 0 }
	const whenOpen = () => {
		if (!store.isClosed) return
		store.callsAfterClose++
		throw new Error('The database connection is not open')
	}

	const appKeys: AuthenticationState['keys'] = {
		get: async (type, ids) => (whenOpen(), keys.get(type, ids)),
		set: async data => (whenOpen(), keys.set(data))
	}
	const auth = {
		creds: { ...initAuthCreds(), me: { id: '100000000001:1@s.whatsapp.net', lid: ME, name: 'Me' } },
		keys: makeCacheableSignalKeyStore(appKeys, logger)
	}
	const friend = makeContact(FRIEND)
	const contacts = new Map([friend, makeContact(MY_PHONE), ...members].map(contact => [contact.jid, contact]))
	const state = {
		/** the devices of a person, only the phone if not given */
		devices: {} as Record<string, number[]>,
		members: members.map(({ jid }) => jid),
		refuseKeysOnce: false,
		keysCanGo: undefined as Promise<void> | undefined
	}

	const connect = async () => {
		const sock = makeWASocket({
			...DEFAULT_CONNECTION_CONFIG,
			auth,
			logger,
			transactionOpts
		})
		const transport = sock.ws as unknown as SyntheticSocket
		const seen: BinaryNode[] = []
		let read = 0
		const answer = async () => {
			while (read < transport.sent.length) {
				const frame = transport.sent[read++]!
				const start = frame.subarray(0, 4).equals(Buffer.from(NOISE_WA_HEADER)) ? 7 : 3
				const node = await decodeBinaryNode(frame.subarray(start))
				seen.push(node)
				if (node.tag !== 'iq') continue
				let content: BinaryNode[] = []
				if (node.attrs.xmlns === 'w:g2' && node.attrs.type === 'get') {
					const participants = state.members.map(jid => ({ tag: 'participant', attrs: { jid } }))
					const attrs = { id: GROUP, subject: 'Group', addressing_mode: 'lid', creation: '1', s_t: '1' }
					content = [{ tag: 'group', attrs, content: participants }]
				} else if (node.attrs.xmlns === 'usync') {
					const list = getBinaryNodeChild(getBinaryNodeChild(node, 'usync'), 'list')
					const devicesOf = (jid: string) => {
						const list = (state.devices[jid] ?? [0]).map(id => ({
							tag: 'device',
							attrs: { id: String(id), 'key-index': '1' }
						}))
						return { tag: 'devices', attrs: {}, content: [{ tag: 'device-list', attrs: {}, content: list }] }
					}

					const users = getBinaryNodeChildren(list, 'user').map(({ attrs }) => ({
						tag: 'user',
						attrs: { jid: attrs.jid! },
						content: [devicesOf(attrs.jid!), { tag: 'lid', attrs: { val: lidOf(attrs.jid!) } }]
					}))
					content = [{ tag: 'usync', attrs: {}, content: [{ tag: 'list', attrs: {}, content: users }] }]
				} else if (node.attrs.xmlns === 'encrypt' && getBinaryNodeChild(node, 'key')) {
					const users = getBinaryNodeChildren(getBinaryNodeChild(node, 'key'), 'user')
					const error = { tag: 'error', attrs: { code: '500', text: 'internal-server-error' } }
					const bundles = users.map(({ attrs }) =>
						state.refuseKeysOnce ? { tag: 'user', attrs, content: [error] } : contacts.get(attrs.jid!)!.bundle
					)
					state.refuseKeysOnce = false
					content = [{ tag: 'list', attrs: {}, content: bundles }]
				}

				const result = { tag: 'iq', attrs: { type: 'result', id: node.attrs.id!, from: node.attrs.to! }, content }
				const arrive = () => transport.emit(`TAG:${node.attrs.id}`, result)
				if (state.keysCanGo && node.attrs.xmlns === 'encrypt') void state.keysCanGo.then(arrive)
				else setImmediate(arrive)
			}
		}

		transport.onSent = () => void answer()
		await new Promise<void>(resolve => process.nextTick(resolve))
		sock.ev.emit('connection.update', { receivedPendingNotifications: true })
		return {
			sock,
			seen,
			send: (id: string, to = GROUP) => sock.relayMessage(to, { conversation: id }, { messageId: id }),
			messages: async () => {
				await pass()
				await answer()
				return seen.filter(node => node.tag === 'message')
			},
			keysAskedFor: () =>
				seen
					.filter(node => node.tag === 'iq' && node.attrs.xmlns === 'encrypt')
					.flatMap(node => getBinaryNodeChildren(getBinaryNodeChild(node, 'key'), 'user'))
					.map(({ attrs }) => attrs.jid!)
		}
	}

	const sessions = () => members.filter(({ jid }) => rows.has(`session/${jid.split('@')[0]}_1.0`)).length
	/** waits until some of the sessions with the members are set up, but not all */
	const halfway = async () => {
		while (sessions() < 8) await pass()
		expect(sessions()).toBeLessThan(members.length)
	}

	return { ...(await connect()), connect, state, contacts, friend, sessions, halfway, rows, store }
}

const receivers = (message: BinaryNode) =>
	getBinaryNodeChildren(getBinaryNodeChild(message, 'participants'), 'to').map(({ attrs }) => attrs.jid!)

/** what a message has for one person alone: the text in a direct chat, the key in a group */
const readOwnPart = async ({ jid, repository }: Contact, message: BinaryNode) => {
	const all = getBinaryNodeChildren(getBinaryNodeChild(message, 'participants'), 'to')
	const to = all.find(({ attrs }) => attrs.jid === jid)
	const enc = getBinaryNodeChild(to, 'enc')
	if (!enc) return
	const type = enc.attrs.type as 'pkmsg' | 'msg'
	const padded = await repository.decryptMessage({ jid: ME, type, ciphertext: enc.content as Uint8Array })
	return proto.Message.decode(unpadRandomMax16(padded))
}

/** what a member reads in a group message */
const readAs = async (member: Contact, message: BinaryNode) => {
	const { repository } = member
	const item = (await readOwnPart(member, message))?.senderKeyDistributionMessage
	if (item) {
		await repository.processSenderKeyDistributionMessage({ item, authorJid: ME })
	}

	const msg = getBinaryNodeChild(message, 'enc')!.content as Uint8Array
	const padded = await repository.decryptGroupMessage({ group: GROUP, authorJid: ME, msg })
	return proto.Message.decode(unpadRandomMax16(padded)).conversation
}

describe('the first message to a large group', () => {
	const ways = ['end', 'destroy', 'disconnect', 'logout'] as const
	const everyone = () => Array.from({ length: MEMBERS }, (_, i) => makeContact(memberJid(i)))
	const open: Array<{ end: (error: undefined) => unknown }> = []
	const start = async (members = everyone(), transactionOpts?: Parameters<typeof setup>[1]) => {
		const all = await setup(members, transactionOpts)
		open.push(all.sock)
		return { ...all, all: members }
	}

	afterEach(async () => {
		for (const sock of open.splice(0)) await sock.end(undefined)
	})

	it('can be read by every member, and so can the messages sent right behind it', async () => {
		const { send, messages, all } = await start()
		await Promise.all([send('one'), send('two'), send('three')])
		const sent = await messages()
		expect(sent.map(({ attrs }) => attrs.id)).toEqual(['one', 'two', 'three'])
		expect(sent.map(message => receivers(message).length)).toEqual([MEMBERS, 0, 0])
		for (const member of all) {
			for (const message of sent) expect(await readAs(member, message)).toBe(message.attrs.id)
		}
	})

	it('does not hold up other chats', async () => {
		const { send, messages, friend, sock, halfway } = await start()
		await send('hello', FRIEND)
		const group = send('group')
		await halfway()
		await Promise.all([send('how', FRIEND), send('are you', FRIEND)])
		expect((await messages()).map(({ attrs }) => attrs.id)).toEqual(['hello', 'how', 'are you'])

		// and a message that arrives meanwhile is read
		const [hello] = await messages()
		expect((await readOwnPart(friend, hello!))?.conversation).toBe('hello')
		const reply = await friend.repository.encryptMessage({ jid: ME, data: Buffer.from('fine') })
		expect(Buffer.from(await sock.signalRepository.decryptMessage({ jid: FRIEND, ...reply })).toString()).toBe('fine')
		await group
		expect((await messages()).map(({ attrs }) => attrs.id)).toEqual(['hello', 'how', 'are you', 'group'])
	})

	/** a friend with six devices, who is in the group too */
	const startWithFriend = async () => {
		const all = await start([...everyone(), makeContact(FRIEND)])
		const devices = [0, 1, 2, 3, 4, 5]
		const jids = devices.map(id => (id ? FRIEND.replace('@', `:${id}@`) : FRIEND))
		all.state.devices[FRIEND] = devices
		for (const jid of jids) all.contacts.set(jid, makeContact(jid))
		return { ...all, friends: jids.map(jid => all.contacts.get(jid)!) }
	}

	it.each([0, 30])('keeps the order of direct messages when keys arrive after %d ms', async delay => {
		const { send, messages, state, friends } = await startWithFriend()
		Object.defineProperty(state, 'keysCanGo', {
			get: () => (delay ? new Promise(resolve => setTimeout(resolve, delay)) : undefined)
		})
		const all = [send('group')]
		const ids = Array.from({ length: 10 }, (_, i) => `m${i}`)
		for (const id of ids) {
			all.push(send(id, FRIEND))
			await new Promise(resolve => setTimeout(resolve, delay / 4))
		}

		await Promise.all(all)
		const sent = (await messages()).filter(({ attrs }) => attrs.to === FRIEND)
		expect(sent.map(({ attrs }) => attrs.id)).toEqual(ids)
		for (const device of friends) {
			for (const message of sent) expect((await readOwnPart(device, message))?.conversation).toBe(message.attrs.id)
		}
	})

	it('sets up a direct message while others take all turns', async () => {
		const { send, messages } = await start()
		let isBusy = true
		const others = Array.from({ length: 16 }, async () => {
			while (isBusy) await takeHandshakeTurn()
		})
		try {
			await send('one', FRIEND)
			expect((await messages()).map(({ attrs }) => attrs.id)).toEqual(['one'])
		} finally {
			isBusy = false
			await Promise.all(others)
		}
	})

	it('sends the next direct message when the one before it fails', async () => {
		const { sock, send, messages } = await start()
		jest.spyOn(sock.signalRepository, 'encryptMessage').mockImplementationOnce(async () => {
			throw new Error('no key')
		})
		jest.spyOn(sock.signalRepository.lidMapping, 'getLIDsForPNs').mockImplementationOnce(async () => {
			throw new Error('lookup failed')
		})
		const [one, two] = await Promise.allSettled([send('one', FRIEND), send('two', FRIEND)])
		expect(one.status).toBe('rejected')
		expect(two.status).toBe('fulfilled')
		expect((await messages()).map(({ attrs }) => attrs.id)).toEqual(['two'])
	})

	it('goes on with a direct chat when a message in it never gets ready', async () => {
		const { sock, send, messages } = await start()
		const setTimer = globalThis.setTimeout
		const timers = jest.spyOn(globalThis, 'setTimeout')
		timers.mockImplementation(((run: () => void, ms?: number) => setTimer(run, ms === 5_000 ? 50 : ms)) as never)
		const hang = () =>
			jest.spyOn(sock.signalRepository, 'validateSession').mockImplementationOnce(() => new Promise(() => {}))
		try {
			hang()
			void send('one', FRIEND).catch(() => {})
			await send('two', FRIEND)
			// only the one right behind it waits for it
			timers.mockImplementation(((run: () => void, ms?: number) => setTimer(run, ms)) as never)
			await send('three', FRIEND)

			hang()
			void send('four', FRIEND).catch(() => {})
			await sock.disconnect()
			;(sock.ws as unknown as SyntheticSocket).isOpen = true
			const started = performance.now()
			// the encryption of this transport has ended, so it can't go out, but it fails without waiting
			await expect(send('five', FRIEND)).rejects.toThrow('Noise session closed')
			expect(performance.now() - started).toBeLessThan(2_000)
			expect((await messages()).map(({ attrs }) => attrs.id)).toEqual(['two', 'three'])
		} finally {
			timers.mockRestore()
		}
	})

	/** a chat in which "one" waits for keys, though the session is there for those after it */
	const startWithWaiting = async () => {
		const all = await start()
		await all.send('hello', FRIEND)
		let keysArrive!: () => void
		all.state.keysCanGo = new Promise(resolve => (keysArrive = resolve))
		const validating = jest.spyOn(all.sock.signalRepository, 'validateSession')
		validating.mockImplementation(async () => ({ exists: false }))
		const asked = all.keysAskedFor().length
		const one = all.send('one', FRIEND)
		while (all.keysAskedFor().length === asked) await pass()
		validating.mockRestore()
		return { ...all, one, keysArrive }
	}

	it('sends a direct message in a transaction of the app that an earlier one waits for', async () => {
		const { sock, send, messages, one, keysArrive } = await startWithWaiting()
		const started = performance.now()
		const session = { type: 'session' as const, id: `${FRIEND.split('@')[0]}_1.0` }
		const keys = sock.authState.keys as unknown as SignalKeyStoreWithRecordTransaction
		const two = keys.transactWith({ records: [session] }, () => send('two', FRIEND))
		keysArrive()
		await Promise.all([one, two])
		expect(performance.now() - started).toBeLessThan(4_000)
		expect((await messages()).map(({ attrs }) => attrs.id).sort()).toEqual(['hello', 'one', 'two'])
	})

	it('keeps the order of direct messages when one in between fails', async () => {
		const { sock, send, messages, one, keysArrive } = await startWithWaiting()
		jest.spyOn(sock.userDevicesCache, 'mget').mockImplementationOnce(() => {
			throw new Error('lookup failed')
		})
		await expect(send('two', FRIEND)).rejects.toThrow('lookup failed')
		const three = send('three', FRIEND)
		for (let i = 0; i < 20; i++) await pass()
		expect((await messages()).map(({ attrs }) => attrs.id)).toEqual(['hello'])
		keysArrive()
		await Promise.all([one, three])
		expect((await messages()).map(({ attrs }) => attrs.id)).toEqual(['hello', 'one', 'three'])
	})

	it('ends direct messages that wait for an earlier one with their connection', async () => {
		const { sock, state, send, messages, store, keysAskedFor } = await start()
		sock.ev.on('connection.update', ({ connection }) => {
			if (connection === 'close') store.isClosed = true
		})
		state.keysCanGo = new Promise(() => {})
		const all = ['one', 'two'].map(id => send(id, FRIEND).catch(error => error.output.statusCode))
		while (keysAskedFor().length < 2) await pass()
		await sock.disconnect()
		expect(await Promise.all(all)).toEqual([428, 428])
		for (let i = 0; i < 10; i++) await pass()
		expect(store.callsAfterClose).toBe(0)
		expect(await messages()).toEqual([])
	})

	/** holds the device lookup of the next message until the returned function is called */
	const holdLookup = (sock: Awaited<ReturnType<typeof start>>['sock']) => {
		const cache = sock.userDevicesCache as unknown as { mget: (ids: string[]) => unknown }
		const mget = cache.mget.bind(cache)
		let release!: () => void
		const released = new Promise<void>(resolve => (release = resolve))
		const looked = jest.spyOn(cache, 'mget').mockImplementationOnce(async ids => {
			await released
			return mget(ids)
		})
		return { looked, release }
	}

	it.each(ways.flatMap(way => [[way, 'waits'] as const, [way, 'is about to wait'] as const]))(
		'after %s(), fails at once for a direct message that %s for an earlier one',
		async (way, when) => {
			const { sock, send, messages } = await start([])
			await send('hello', FRIEND)
			const outcome = (id: string) =>
				send(id, FRIEND).then(
					() => 'sent',
					(error: Error) => error.message
				)
			const one = holdLookup(sock)
			const calls = one.looked.mock.calls.length
			const first = outcome('one')
			while (one.looked.mock.calls.length === calls) await pass()
			const two = when === 'waits' ? undefined : holdLookup(sock)
			const second = outcome('two')
			for (let i = 0; i < 20; i++) await pass()
			await sock[way](undefined)
			two?.release()
			const limit = new Promise(resolve => setTimeout(resolve, 1_000, 'still waiting'))
			const result = await Promise.race([second, limit])
			one.release()
			await Promise.all([first, second])
			expect(result).toBe('Connection Closed')
			expect((await messages()).map(({ attrs }) => attrs.id)).toEqual(['hello'])
		}
	)

	it.each(['closes', 'clears'])('replaces no session for a retry in a store that the app %s', async how => {
		const { sock, send, keysAskedFor, store, rows } = await start()
		await send('hello', FRIEND)
		const asked = keysAskedFor().length
		sock.ev.on('connection.update', ({ connection }) => {
			if (connection !== 'close') return
			if (how === 'closes') store.isClosed = true
			else rows.clear()
		})
		// others take all turns
		let isBusy = true
		for (let i = 0; i < 16; i++) {
			void (async () => {
				while (isBusy) await takeHandshakeTurn()
			})()
		}

		const retry = { count: '1', id: 'hello', t: '1700000000', v: '1', error: '7' }
		sock.ws.emit('CB:receipt', {
			tag: 'receipt',
			attrs: { from: FRIEND, id: 'hello', type: 'retry', t: '1700000000' },
			content: [{ tag: 'retry', attrs: retry }]
		})
		while (keysAskedFor().length === asked) await pass()
		await pass()
		await sock.end(undefined)
		isBusy = false
		for (let i = 0; i < 40; i++) await pass()
		expect(store.callsAfterClose).toBe(0)
		if (how === 'clears') expect([...rows.keys()]).toEqual([])
	})

	it('does not go out without the key of a new member when the connection ends as a lost session is set up', async () => {
		const [late, ...others] = everyone() as [Contact, ...Contact[]]
		const { sock, state, send, messages } = await start([late, ...others])
		state.members = others.map(({ jid }) => jid)
		await send('one')
		state.members.push(late.jid)
		const node = {
			tag: 'notification',
			attrs: { id: 'n1', from: GROUP, type: 'w:gp2', t: '1', participant: others[0]!.jid },
			content: [{ tag: 'add', attrs: {}, content: [{ tag: 'participant', attrs: { jid: late.jid } }] }]
		}
		sock.ws.emit('CB:notification,type:w:gp2', node)
		sock.ws.emit('CB:notification', node)
		const { encryptMessage, injectE2ESession } = sock.signalRepository
		jest.spyOn(sock.signalRepository, 'encryptMessage').mockImplementationOnce(async message => {
			await sock.signalRepository.deleteSession([late.jid])
			jest.spyOn(sock.signalRepository, 'injectE2ESession').mockImplementationOnce(async bundle => {
				await injectE2ESession(bundle)
				await sock.disconnect()
				void sock.connect().catch(() => {})
				await pass()
			})
			return encryptMessage(message)
		})
		await expect(send('two')).rejects.toThrow('Connection Closed')
		expect((await messages()).map(({ attrs }) => attrs.id)).toEqual(['one'])
	})

	it('reaches everyone with the next connection when the socket ends meanwhile', async () => {
		const { sock, send, messages, halfway, connect, sessions, all } = await start()
		const first = send('one').then(
			() => 'sent',
			() => 'failed'
		)
		await halfway()
		const ready = sessions()
		// closing can take a while
		const transport = sock.ws as unknown as SyntheticSocket
		transport.close = async () => {
			transport.isOpen = false
			for (let i = 0; i < 5; i++) await pass()
		}

		await sock.end(undefined)
		expect(sessions()).toBe(ready)
		expect(ready).toBeGreaterThan(0)
		expect(ready).toBeLessThan(MEMBERS)
		expect(await first).toBe('failed')
		expect(await messages()).toEqual([])
		// nothing goes on in the background
		for (let i = 0; i < MEMBERS; i++) await pass()
		expect(sessions()).toBe(ready)

		const again = await connect()
		open.push(again.sock)
		await again.send('two')
		const [message] = await again.messages()
		expect(receivers(message!)).toHaveLength(MEMBERS)
		// sessions that were set up are used, not replaced
		expect(again.keysAskedFor()).toHaveLength(MEMBERS - ready)
		for (const member of all) expect(await readAs(member, message!)).toBe('two')
	})

	it.each(ways)('fails at once and leaves a store alone that the app closes after %s()', async way => {
		// the default: a failed write is tried again for half a minute
		const { sock, send, messages, halfway, store } = await start(everyone(), DEFAULT_CONNECTION_CONFIG.transactionOpts)
		sock.ev.on('connection.update', ({ connection }) => {
			if (connection === 'close') store.isClosed = true
		})
		const first = send('one').then(
			() => 'sent',
			(error: Error) => error.message
		)
		await halfway()
		await sock[way](undefined)
		expect(await first).toBe('Connection Closed')
		for (let i = 0; i < MEMBERS; i++) await pass()
		expect(store).toEqual({ isClosed: true, callsAfterClose: 0 })
		expect(await messages()).toEqual([])
	})

	it('does not send on a new connection when the last session write finishes late', async () => {
		const { sock, send, messages } = await start([makeContact(memberJid(0))])
		const inject = sock.signalRepository.injectE2ESession
		jest.spyOn(sock.signalRepository, 'injectE2ESession').mockImplementationOnce(async bundle => {
			await inject(bundle)
			await sock.disconnect()
			;(sock.ws as unknown as SyntheticSocket).isOpen = true
		})

		await expect(send('one')).rejects.toThrow('Connection Closed')
		expect(await messages()).toEqual([])
	})

	it('leaves the store alone, too, when only the second query for keys gets them', async () => {
		const { sock, state, send, messages, halfway, store, keysAskedFor } = await start()
		sock.ev.on('connection.update', ({ connection }) => {
			if (connection === 'close') store.isClosed = true
		})
		state.refuseKeysOnce = true
		const first = send('one').then(
			() => 'sent',
			(error: Error) => error.message
		)
		await halfway()
		expect(keysAskedFor()).toHaveLength(MEMBERS * 2)
		await sock.end(undefined)
		expect(await first).toBe('Connection Closed')
		for (let i = 0; i < MEMBERS; i++) await pass()
		expect(store).toEqual({ isClosed: true, callsAfterClose: 0 })
		expect(await messages()).toEqual([])
	})

	it.each(['new', 'known'])('stops a device lookup that sets up sessions for %s LIDs', async kind => {
		const { sock, halfway, sessions, store, all } = await start()
		sock.ev.on('connection.update', ({ connection }) => {
			if (connection === 'close') store.isClosed = true
		})
		const pairs = all.map(({ jid }) => ({ lid: jid, pn: phoneOf(jid) }))
		if (kind === 'known') await sock.signalRepository.lidMapping.storeLIDPNMappings(pairs)
		const phones = pairs.map(({ pn }) => pn)
		const lookup = sock.getUSyncDevices(phones, false, false).then(
			() => 'done',
			(error: Error) => error.message
		)
		await halfway()
		const ready = sessions()
		await sock.end(undefined)
		expect(await lookup).toBe('Connection Closed')
		for (let i = 0; i < MEMBERS; i++) await pass()
		expect(sessions()).toBe(ready)
		expect(store).toEqual({ isClosed: true, callsAfterClose: 0 })
	})

	describe('while others with less left to do take all turns', () => {
		let isBusy = false
		const keepBusy = (left: number) => {
			isBusy = true
			for (let i = 0; i < 16; i++) {
				void (async () => {
					// they came first, or the group would get every fourth turn
					while (isBusy) await takeHandshakeTurn(left, { place: -1 })
				})()
			}
		}

		// With the same number of devices, a message with keys goes before one still asking for them.
		beforeEach(() => keepBusy(MEMBERS))
		afterEach(async () => {
			isBusy = false
			await passes(10)
		})
		const passes = async (count: number) => {
			for (let i = 0; i < count; i++) await pass()
		}

		/** the server sends the keys of the first message only when `answer` is called */
		const startLate = async (refuseKeysOnce = false) => {
			isBusy = false
			const all = await start()
			all.state.refuseKeysOnce = refuseKeysOnce
			let answer!: () => void
			all.state.keysCanGo = new Promise(resolve => (answer = resolve))
			const first = all.send('one').then(
				() => 'sent',
				(error: Error) => error.message
			)
			while (!all.keysAskedFor().length) await pass()
			keepBusy(refuseKeysOnce ? MEMBERS : MEMBERS - 1)
			return { ...all, first, answer }
		}

		it('waits when the keys arrive late, and reaches everyone', async () => {
			const { first, answer, sessions, messages, all } = await startLate()
			answer()
			await passes(30)
			expect(sessions()).toBe(0)
			isBusy = false
			expect(await first).toBe('sent')
			const [message] = await messages()
			for (const member of all) expect(await readAs(member, message!)).toBe('one')
		})

		it('waits for a turn before asking again for refused keys', async () => {
			const { first, answer, keysAskedFor, sock } = await startLate(true)
			answer()
			await passes(30)
			await sock.disconnect()
			expect(await first).toBe('Connection Closed')
			expect(keysAskedFor()).toHaveLength(MEMBERS)
		})

		it('lets others send while the server does not answer', async () => {
			const { messages } = await startLate()
			isBusy = false
			const other = await start()
			await other.send('two')
			expect(receivers((await other.messages())[0]!)).toHaveLength(MEMBERS)
			expect(await messages()).toEqual([])
		})

		it.each(['before the keys arrive', 'after they have arrived'])('fails at once when it ends %s', async when => {
			const { sock, first, answer, sessions, messages, store } = await startLate()
			sock.ev.on('connection.update', ({ connection }) => {
				if (connection === 'close') store.isClosed = true
			})
			if (when === 'after they have arrived') {
				answer()
				await passes(30)
			}

			const before = performance.now()
			await sock.end(undefined)
			expect(await first).toBe('Connection Closed')
			expect(performance.now() - before).toBeLessThan(400)
			answer()
			isBusy = false
			await passes(MEMBERS)
			expect(sessions()).toBe(0)
			expect(store).toEqual({ isClosed: true, callsAfterClose: 0 })
			expect(await messages()).toEqual([])
		})

		it('waits before it asks for the keys, does not hold up other chats and reaches everyone', async () => {
			const { send, messages, keysAskedFor, all } = await start()
			const first = send('one')
			await passes(30)
			expect(keysAskedFor()).toEqual([])
			await send('hello', FRIEND)
			expect((await messages()).map(({ attrs }) => attrs.id)).toEqual(['hello'])
			isBusy = false
			await first
			const message = (await messages()).at(-1)!
			for (const member of all) expect(await readAs(member, message)).toBe('one')
		})

		it('stops reading sessions when the connection ends during validation', async () => {
			const { sock, store, all } = await start()
			jest.spyOn(sock.signalRepository, 'validateSession').mockImplementationOnce(async () => {
				await sock.disconnect()
				store.isClosed = true
				return { exists: false }
			})
			await expect(sock.assertSessions(all.map(member => member.jid))).rejects.toThrow('Connection Closed')
			expect(store.callsAfterClose).toBe(0)
		})

		it('does not queue if the connection ended during the device lookup', async () => {
			const { sock, keysAskedFor, all } = await start()
			jest.spyOn(sock.signalRepository.lidMapping, 'getLIDsForPNs').mockImplementationOnce(async () => {
				await sock.disconnect()
				return []
			})
			const lookup = sock.assertSessions(
				all.map(member => phoneOf(member.jid)),
				true
			)
			await expect(Promise.race([lookup, pass()])).rejects.toThrow('Connection Closed')
			expect(keysAskedFor()).toEqual([])
		})

		it('does not ask for keys on the next connection of the same socket', async () => {
			const { sock, send, messages, keysAskedFor } = await start()
			const first = send('one').catch((error: Error) => error.message)
			await passes(30)
			const second = send('two').catch((error: Error) => error.message)
			// Reopen before the waiting send resumes, or the transport itself will reject the query.
			const closing = sock.disconnect()
			;(sock.ws as unknown as SyntheticSocket).isOpen = true
			await closing
			expect(await first).toBe('Connection Closed')
			isBusy = false
			expect(await second).toBe('Connection Closed')
			expect(keysAskedFor()).toEqual([])
			expect(await messages()).toEqual([])
		})

		it.each(ways)('fails at once after %s() and does not use the store any more', async way => {
			const { sock, send, messages, keysAskedFor, store, connect } = await start()
			sock.ev.on('connection.update', ({ connection }) => {
				if (connection === 'close') store.isClosed = true
			})
			const first = send('one').then(
				() => 'sent',
				(error: Error) => error.message
			)
			await passes(30)
			const before = performance.now()
			await sock[way](undefined)
			expect(await first).toBe('Connection Closed')
			expect(performance.now() - before).toBeLessThan(400)
			isBusy = false
			await passes(MEMBERS)
			expect(store).toEqual({ isClosed: true, callsAfterClose: 0 })
			expect(keysAskedFor()).toEqual([])
			expect(await messages()).toEqual([])

			store.isClosed = false
			const again = await connect()
			open.push(again.sock)
			await again.send('two')
			expect(receivers((await again.messages())[0]!)).toHaveLength(MEMBERS)
		})
	})

	it('puts nothing back into a store that the app clears after a logout', async () => {
		const { sock, send, halfway, rows } = await start()
		sock.ev.on('connection.update', ({ connection }) => {
			if (connection === 'close') rows.clear()
		})
		const first = send('one').catch(() => 'failed')
		await halfway()
		await sock.logout()
		expect(await first).toBe('failed')
		for (let i = 0; i < MEMBERS; i++) await pass()
		expect([...rows.keys()]).toEqual([])
	})

	it('does not go out with the next connection of the same socket, as most members could not read it', async () => {
		const { sock, send, messages, halfway, sessions, keysAskedFor } = await start()
		const first = send('one').catch(() => 'failed')
		await halfway()
		await sock.disconnect()
		const ready = sessions()
		void sock.connect().catch(() => {})
		expect(await first).toBe('failed')
		expect(sessions()).toBe(ready)
		expect(await messages()).toEqual([])
		expect(keysAskedFor()).toHaveLength(MEMBERS)
		await send('two')
		const [message] = await messages()
		expect(receivers(message!)).toHaveLength(MEMBERS)
	})

	it('is followed by messages to the members of that time when somebody joins or leaves meanwhile', async () => {
		const members = everyone()
		const [late, ...others] = members as [Contact, ...Contact[]]
		const { sock, state, send, messages, halfway } = await start(members)
		state.members = others.map(({ jid }) => jid)
		const first = send('one')
		await halfway()
		const change = (tag: string, jid: string, id: string) => {
			const node = {
				tag: 'notification',
				attrs: { id, from: GROUP, type: 'w:gp2', t: '1', participant: others[0]!.jid },
				content: [{ tag, attrs: {}, content: [{ tag: 'participant', attrs: { jid } }] }]
			}
			// a connection emits both for a stanza
			sock.ws.emit('CB:notification,type:w:gp2', node)
			sock.ws.emit('CB:notification', node)
		}

		const left = others.at(-1)!
		change('add', late.jid, 'n1')
		change('remove', left.jid, 'n2')
		state.members = members.filter(member => member !== left).map(({ jid }) => jid)
		await first
		await send('two')

		const [one, two] = (await messages()) as [BinaryNode, BinaryNode]
		expect(receivers(one).sort()).toEqual(others.map(({ jid }) => jid).sort())
		expect(receivers(two)).toContain(late.jid)
		expect(receivers(two)).not.toContain(left.jid)
		expect(await readAs(late, two)).toBe('two')
		await expect(readAs(left, two)).rejects.toThrow()
	})

	it('reaches the others when the keys of one member cannot be used', async () => {
		const members = everyone()
		const broken = members[5]!
		const skey = getBinaryNodeChild(broken.bundle, 'skey')!
		;(getBinaryNodeChild(skey, 'signature')!.content as Uint8Array)[3]! ^= 1
		const { send, messages } = await start(members)
		await send('one')
		const [message] = await messages()
		expect(receivers(message!)).toHaveLength(MEMBERS - 1)
		expect(receivers(message!)).not.toContain(broken.jid)
		for (const member of members.filter(member => member !== broken)) {
			expect(await readAs(member, message!)).toBe('one')
		}
	})

	it('can be sent in a transaction of the app', async () => {
		const { sock, send, messages, sessions, all } = await start()
		await sock.authState.keys.transaction(async () => {
			await send('one')
			expect(sessions()).toBe(0)
		}, 'app')
		expect(sessions()).toBe(MEMBERS)
		const [message] = await messages()
		for (const member of all) expect(await readAs(member, message!)).toBe('one')
	})
})
