import { jest } from '@jest/globals'
import { EventEmitter } from 'events'
import P from 'pino'
import type { AuthenticationState, CacheStore, SignalDataTypeMap, SocketConfig } from '../../Types'
import type { BinaryNode } from '../../WABinary'

class SyntheticSocket extends EventEmitter {
	sent: Buffer[] = []
	isOpen = true
	isClosed = false
	isClosing = false
	isConnecting = false
	onSent?: () => void
	connect() {}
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
const { initAuthCreds } = await import('../../Utils/auth-utils')
const { makeLibSignalRepository } = await import('../../Signal/libsignal')
const { decodeBinaryNode, getBinaryNodeChild, getBinaryNodeChildren } = await import('../../WABinary')
const { contactHash } = await import('../../Socket/device-cache')

const ALICE = '200000000002@lid'
const ME = '100000000002@lid'
const HASH = '2:AAAAAAAA'

const createAuthState = (): AuthenticationState => {
	const rows = new Map<string, unknown>()
	return {
		creds: { ...initAuthCreds(), me: { id: '100000000001:1@s.whatsapp.net', lid: '100000000002:1@lid', name: 'Me' } },
		keys: {
			get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) =>
				Object.fromEntries(ids.filter(id => rows.has(`${type}/${id}`)).map(id => [id, rows.get(`${type}/${id}`)])) as {
					[id: string]: SignalDataTypeMap[T]
				},
			set: async data => {
				for (const [type, entries] of Object.entries(data)) {
					for (const [id, value] of Object.entries(entries)) rows.set(`${type}/${id}`, value)
				}
			}
		}
	}
}

/** A socket whose server knows the devices in `state.devices` */
const setup = async (config: Partial<SocketConfig> = {}) => {
	const state = { devices: { [ALICE]: [0], [ME]: [0, 1] } as Record<string, number[]>, failLookups: false }
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		auth: createAuthState(),
		logger: P({ level: 'silent' }),
		transactionOpts: { maxCommitRetries: 1, delayBetweenTriesMs: 0 },
		makeSignalRepository: (auth, logger, lookup) => {
			const repo = makeLibSignalRepository(auth, logger, lookup)
			repo.validateSession = async () => ({ exists: true })
			repo.encryptMessage = async () => ({ type: 'msg', ciphertext: Buffer.from('pairwise') })
			return repo
		},
		...config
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
			const attrs = { id: node.attrs.id!, from: node.attrs.to! }
			let result: BinaryNode = { tag: 'iq', attrs: { ...attrs, type: 'result' } }
			if (node.attrs.xmlns === 'usync') {
				const list = getBinaryNodeChild(getBinaryNodeChild(node, 'usync'), 'list')
				const users = getBinaryNodeChildren(list, 'user').map(({ attrs: { jid } }) => ({
					tag: 'user',
					attrs: { jid: jid! },
					content: [
						{
							tag: 'devices',
							attrs: {},
							content: [
								{
									tag: 'device-list',
									attrs: {},
									content: (state.devices[jid!] ?? []).map(id => ({
										tag: 'device',
										attrs: { id: String(id), 'key-index': '1' }
									}))
								}
							]
						}
					]
				}))
				result.content = [{ tag: 'usync', attrs: {}, content: [{ tag: 'list', attrs: {}, content: users }] }]
				if (state.failLookups) {
					result = {
						tag: 'iq',
						attrs: { ...attrs, type: 'error' },
						content: [{ tag: 'error', attrs: { code: '503', text: 'busy' } }]
					}
				}
			}

			setImmediate(() => transport.emit(`TAG:${node.attrs.id}`, result))
		}
	}

	transport.onSent = () => void answer()
	await new Promise<void>(resolve => process.nextTick(resolve))
	sock.ev.emit('connection.update', { receivedPendingNotifications: true })
	/** lets detached work end */
	const settle = async () => {
		for (let i = 0; i < 30; i++) await new Promise(resolve => setImmediate(resolve))
	}

	return {
		sock,
		state,
		settle,
		send: async (id: string, to = ALICE) => {
			await sock.relayMessage(to, { conversation: id }, { messageId: id })
			await settle()
		},
		/** the devices of each stanza of a message, in the order they were sent */
		sentTo: (id: string) =>
			seen
				.filter(node => node.tag === 'message' && node.attrs.id === id)
				.map(node =>
					getBinaryNodeChildren(getBinaryNodeChild(node, 'participants'), 'to').map(({ attrs }) => attrs.jid)
				),
		stanzas: (id: string) => seen.filter(node => node.tag === 'message' && node.attrs.id === id),
		lookups: () => seen.filter(node => node.tag === 'iq' && node.attrs.xmlns === 'usync').length,
		ack: async (id: string, attrs: BinaryNode['attrs'] = {}) => {
			sock.ws.emit('CB:ack,class:message', { tag: 'ack', attrs: { from: ALICE, id, class: 'message', ...attrs } })
			await settle()
		},
		notify: async (attrs: BinaryNode['attrs'], child: BinaryNode) => {
			sock.ws.emit('CB:notification', {
				tag: 'notification',
				attrs: { id: 'n1', type: 'devices', t: '1', ...attrs },
				content: [child]
			})
			await settle()
		}
	}
}

describe('devices of a contact that a message missed', () => {
	let current: Awaited<ReturnType<typeof setup>> | undefined
	const start = async (config?: Partial<SocketConfig>) => (current = await setup(config))
	afterEach(async () => {
		await current?.sock.end(undefined)
		current = undefined
	})

	const MY_PHONE = ME
	const NEW_DEVICE = '200000000002:7@lid'

	it('sends the message to a new device after an ack with a hash', async () => {
		const { state, send, ack, sentTo, stanzas, lookups } = await start()
		await send('a')
		expect(sentTo('a')).toEqual([[MY_PHONE, ALICE]])
		state.devices[ALICE] = [0, 7]
		await ack('a', { phash: HASH })
		expect(sentTo('a')).toEqual([[MY_PHONE, ALICE], [NEW_DEVICE]])
		expect(stanzas('a').map(({ attrs }) => attrs.device_fanout)).toEqual([undefined, 'false'])
		expect(lookups()).toBe(2)
		// the next message goes there at once
		await send('b')
		expect(sentTo('b')).toEqual([[MY_PHONE, ALICE, NEW_DEVICE]])
		expect(lookups()).toBe(2)
	})

	it('sends a copy to a new device of ours', async () => {
		const { state, send, ack, sentTo } = await start()
		await send('a')
		state.devices[ME] = [0, 1, 5]
		await ack('a', { phash: HASH })
		expect(sentTo('a')[1]).toEqual(['100000000002:5@lid'])
	})

	it('sends one copy to a new device of ours in the chat with yourself', async () => {
		const { state, send, ack, sentTo } = await start()
		await send('a', ME)
		state.devices[ME] = [0, 1, 5]
		await ack('a', { phash: HASH, from: ME })
		expect(sentTo('a')[1]).toEqual(['100000000002:5@lid'])
	})

	it('sends nothing again when the lists are the same, and does not look them up for each message', async () => {
		const { send, ack, sentTo, lookups } = await start()
		for (const id of ['a', 'b', 'c']) {
			await send(id)
			await ack(id, { phash: HASH })
			expect(sentTo(id)).toHaveLength(1)
		}

		expect(lookups()).toBe(2)
	})

	it('looks again within the minute when the hash changes', async () => {
		const { state, send, ack, sentTo, lookups } = await start()
		await send('a')
		await ack('a', { phash: HASH })
		state.devices[ALICE] = [0, 7]
		await send('b')
		await ack('b', { phash: '2:BBBBBBBB' })
		expect(sentTo('b')[1]).toEqual([NEW_DEVICE])
		expect(lookups()).toBe(3)
	})

	it('does not send a message again that was deleted meanwhile', async () => {
		const { sock, state, send, ack, sentTo, settle } = await start()
		await send('a')
		const key = { remoteJid: ALICE, fromMe: true, id: 'a' }
		await sock.sendMessage(ALICE, { delete: key })
		state.devices[ALICE] = [0, 7]
		await ack('a', { phash: HASH })
		expect(sentTo('a')).toHaveLength(1)
		// deleted while the devices are looked up
		state.devices[ALICE] = [0]
		await send('b')
		state.devices[ALICE] = [0, 8]
		const acked = ack('b', { phash: '2:BBBBBBBB' })
		await sock.sendMessage(ALICE, { delete: { ...key, id: 'b' } })
		await acked
		await settle()
		expect(sentTo('b')).toHaveLength(1)
	})

	it('does not report the message as failed when only the new device could not get it', async () => {
		const { sock, state, send, ack, sentTo } = await start()
		const updates: unknown[] = []
		sock.ev.on('messages.update', update => updates.push(...update))
		await send('a')
		state.devices[ALICE] = [0, 7]
		await ack('a', { phash: HASH })
		expect(sentTo('a')).toHaveLength(2)
		await ack('a', { error: '479' })
		sock.ev.flush()
		expect(updates).toEqual([])
		await send('b')
		await ack('b', { error: '479' })
		sock.ev.flush()
		expect(updates).toHaveLength(1)
	})

	it('reaches the new device with every message that missed it, with one lookup', async () => {
		const { state, send, ack, sentTo, lookups } = await start()
		await send('a')
		await send('b')
		state.devices[ALICE] = [0, 7]
		await Promise.all([ack('a', { phash: HASH }), ack('b', { phash: HASH })])
		expect(sentTo('a')[1]).toEqual([NEW_DEVICE])
		expect(sentTo('b')[1]).toEqual([NEW_DEVICE])
		expect(lookups()).toBe(2)
	})

	it('looks the devices up again after a failed lookup', async () => {
		const { state, send, ack, sentTo } = await start()
		await send('a')
		state.devices[ALICE] = [0, 7]
		state.failLookups = true
		await ack('a', { phash: HASH })
		expect(sentTo('a')).toHaveLength(1)
		state.failLookups = false
		await send('b')
		await ack('b', { phash: HASH })
		expect(sentTo('b')[1]).toEqual([NEW_DEVICE])
	})

	it.each([
		['no hash', {}],
		['an error', { phash: HASH, error: '479' }]
	])('does nothing after an ack with %s', async (_, attrs) => {
		const { state, send, ack, sentTo, lookups } = await start()
		await send('a')
		state.devices[ALICE] = [0, 7]
		await ack('a', attrs)
		expect(sentTo('a')).toHaveLength(1)
		expect(lookups()).toBe(1)
	})

	it('sends the message again only once, also when a second hash comes', async () => {
		const { state, send, ack, sentTo } = await start()
		await send('a')
		state.devices[ALICE] = [0, 7]
		await ack('a', { phash: HASH })
		await ack('a', { phash: HASH })
		expect(sentTo('a')).toHaveLength(2)
	})

	const update = (hash = 'none'): BinaryNode => ({ tag: 'update', attrs: { hash } })

	it('looks the devices up again after a notification that only says they changed', async () => {
		const { state, send, notify, sentTo } = await start()
		await send('a')
		state.devices[ALICE] = [0, 7]
		await notify({ from: ALICE }, update())
		await send('b')
		expect(sentTo('b')).toEqual([[MY_PHONE, ALICE, NEW_DEVICE]])
	})

	it('finds the contact of such a notification by its hash', async () => {
		const { state, send, notify, sentTo, lookups } = await start()
		await send('a')
		state.devices[ALICE] = [0, 7]
		await notify({ from: '300000000009@lid' }, update('AAAA'))
		await send('b')
		expect(sentTo('b')).toEqual([[MY_PHONE, ALICE]])
		expect(lookups()).toBe(1)
		await notify({ from: '300000000009@lid', id: 'n2' }, update(contactHash('200000000002')))
		await send('c')
		expect(sentTo('c')).toEqual([[MY_PHONE, ALICE, NEW_DEVICE]])
	})

	const appCache = (keys?: (all: string[]) => unknown) => {
		const rows = new Map<string, unknown>()
		const cache: CacheStore = {
			get: <T>(key: string) => rows.get(key) as T | undefined,
			set: (key, value) => void rows.set(key, value),
			del: key => void rows.delete(key),
			flushAll: () => rows.clear()
		}
		return keys ? Object.assign(cache, { keys: () => keys([...rows.keys()]) }) : cache
	}

	it('finds the contact by its hash in a cache of the app that answers with a promise', async () => {
		const { state, send, notify, sentTo } = await start({ userDevicesCache: appCache(async all => all) })
		await send('a')
		state.devices[ALICE] = [0, 7]
		await notify({ from: '300000000009@lid' }, update(contactHash('200000000002')))
		await send('b')
		expect(sentTo('b')).toEqual([[MY_PHONE, ALICE, NEW_DEVICE]])
	})

	it.each([
		['has no keys()', undefined],
		['fails to list its keys', () => Promise.reject(new Error('offline'))]
	])('drops the list of the named contact from a cache of the app that %s', async (_, keys) => {
		const userDevicesCache = appCache(keys)
		const { state, send, notify, sentTo } = await start({ userDevicesCache })
		await send('a')
		state.devices[ALICE] = [0, 7]
		await notify({ from: ALICE }, update('AAAA'))
		await send('b')
		expect(sentTo('b')).toEqual([[MY_PHONE, ALICE, NEW_DEVICE]])
	})
})
