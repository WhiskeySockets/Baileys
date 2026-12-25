import { jest } from '@jest/globals'
import { EventEmitter } from 'events'
import P from 'pino'
import type { AuthenticationState, CacheStore, RecentMessageCacheOptions, SignalDataTypeMap } from '../../Types'
import type { BinaryNode } from '../../WABinary'

class SyntheticSocket extends EventEmitter {
	sent: Buffer[] = []
	isOpen = true
	isClosed = false
	isClosing = false
	isConnecting = false
	connect() {}
	async close() {
		this.isOpen = false
	}
	send(bytes: Uint8Array, done?: (error?: Error) => void) {
		this.sent.push(Buffer.from(bytes))
		done?.()
		return true
	}
}

jest.unstable_mockModule('../../Socket/Client/websocket', () => ({ WebSocketClient: SyntheticSocket }))
const { default: makeWASocket } = await import('../../Socket')
const { DEFAULT_CONNECTION_CONFIG, NOISE_WA_HEADER } = await import('../../Defaults')
const { initAuthCreds } = await import('../../Utils/auth-utils')
const { makeLibSignalRepository } = await import('../../Signal/libsignal')
const { decodeBinaryNode } = await import('../../WABinary')

const GROUP_JID = '120363000000001@g.us'
const RECIPIENT_USER = '200000000002@lid'
const RECIPIENT_DEVICE = '200000000002:2@lid'

const createAuthState = (meId: string, meLid: string): AuthenticationState => {
	const rows = new Map<string, unknown>()
	return {
		creds: {
			...initAuthCreds(),
			me: { id: meId, lid: meLid, name: 'Synthetic' }
		},
		keys: {
			get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) =>
				Object.fromEntries(ids.filter(id => rows.has(`${type}/${id}`)).map(id => [id, rows.get(`${type}/${id}`)])) as {
					[id: string]: SignalDataTypeMap[T]
				},
			set: async data => {
				for (const [type, entries] of Object.entries(data)) {
					for (const [id, value] of Object.entries(entries)) {
						rows.set(`${type}/${id}`, value)
					}
				}
			}
		}
	}
}

const retryReceiptNode = (id: string): BinaryNode => ({
	tag: 'receipt',
	attrs: {
		id,
		from: GROUP_JID,
		participant: RECIPIENT_DEVICE,
		type: 'retry',
		t: String(Math.floor(Date.now() / 1000))
	},
	content: [
		{ tag: 'retry', attrs: { count: '1' } },
		{ tag: 'registration', attrs: {}, content: Buffer.from([0, 0, 0, 1]) },
		{
			tag: 'keys',
			attrs: {},
			content: [
				{ tag: 'type', attrs: {}, content: Buffer.from([5]) },
				{ tag: 'identity', attrs: {}, content: Buffer.alloc(32, 1) },
				{
					tag: 'skey',
					attrs: {},
					content: [
						{ tag: 'id', attrs: {}, content: Buffer.from([0, 0, 1]) },
						{ tag: 'value', attrs: {}, content: Buffer.alloc(32, 2) },
						{ tag: 'signature', attrs: {}, content: Buffer.alloc(64, 3) }
					]
				}
			]
		}
	]
})

const sentNodes = (transport: SyntheticSocket) =>
	Promise.all(
		transport.sent.map(frame =>
			decodeBinaryNode(frame.subarray(frame.subarray(0, 4).equals(Buffer.from(NOISE_WA_HEADER)) ? 7 : 3))
		)
	)

const waitForAck = async (transport: SyntheticSocket, id: string) => {
	for (let i = 0; i < 100; i++) {
		if ((await sentNodes(transport)).some(node => node.tag === 'ack' && node.attrs.id === id)) {
			return
		}

		await new Promise(resolve => setTimeout(resolve, 10))
	}

	throw new Error(`no ack was sent for ${id}`)
}

const createGroupSocket = async (
	auth: AuthenticationState,
	recentMessageCache?: RecentMessageCacheOptions,
	detectGroupDistributionMismatch = false
) => {
	const cacheRows = new Map<string, unknown>([[RECIPIENT_USER, [{ user: '200000000002', server: 'lid', device: 2 }]]])
	const userDevicesCache: CacheStore = {
		get: <T>(key: string) => cacheRows.get(key) as T | undefined,
		set: (key, value) => {
			cacheRows.set(key, value)
		},
		del: key => cacheRows.delete(key),
		flushAll: () => cacheRows.clear()
	}

	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		auth,
		logger: P({ level: 'silent' }),
		userDevicesCache,
		recentMessageCache,
		detectGroupDistributionMismatch,
		transactionOpts: { maxCommitRetries: 1, delayBetweenTriesMs: 0 },
		cachedGroupMetadata: async () => ({
			id: GROUP_JID,
			subject: 'Synthetic',
			owner: undefined,
			participants: [{ id: RECIPIENT_USER, admin: null }]
		}),
		makeSignalRepository: (state, logger, lookup) => {
			const repo = makeLibSignalRepository(state, logger, lookup)
			repo.validateSession = async () => ({ exists: true })
			repo.injectE2ESession = async () => {}

			repo.encryptMessage = async () => ({ type: 'msg', ciphertext: Buffer.from('synthetic-retry') })
			repo.encryptGroupMessage = async () => ({
				ciphertext: Buffer.from('synthetic-group'),
				senderKeyDistributionMessage: Buffer.from('synthetic-skdm')
			})
			return repo
		}
	})

	await new Promise<void>(resolve => process.nextTick(resolve))
	sock.ev.emit('connection.update', { receivedPendingNotifications: true })
	return { sock, transport: sock.ws as unknown as SyntheticSocket }
}

describe('groupReconnectScope socket reconnects and account isolation', () => {
	it('resends a cached group message after reconnect when groupReconnectScope is reused', async () => {
		const auth = createAuthState('100000000001:1@s.whatsapp.net', '100000000002:1@lid')
		const scope = {}
		const msgId = 'reconnect-group-msg'

		const first = await createGroupSocket(auth, { groupReconnectScope: scope })
		try {
			await first.sock.relayMessage(
				GROUP_JID,
				{ conversation: 'survives reconnect' },
				{ messageId: msgId, useCachedGroupMetadata: true, useUserDevicesCache: true }
			)
		} finally {
			await first.sock.end(new Error('simulated disconnect'))
		}

		const second = await createGroupSocket(auth, { groupReconnectScope: scope })
		try {
			second.sock.ws.emit('CB:receipt', retryReceiptNode(msgId))
			await waitForAck(second.transport, msgId)

			const resent = (await sentNodes(second.transport)).filter(
				node => node.tag === 'message' && node.attrs.id === msgId
			)
			expect(resent).toHaveLength(1)
			expect(resent[0]?.attrs.participant).toBe(RECIPIENT_DEVICE)
		} finally {
			await second.sock.end(new Error('test complete'))
		}
	})

	it('keeps the default per-socket behavior when groupReconnectScope is omitted', async () => {
		const auth = createAuthState('100000000001:1@s.whatsapp.net', '100000000002:1@lid')
		const msgId = 'default-no-scope-msg'

		const first = await createGroupSocket(auth)
		try {
			await first.sock.relayMessage(
				GROUP_JID,
				{ conversation: 'not retained by default' },
				{ messageId: msgId, useCachedGroupMetadata: true, useUserDevicesCache: true }
			)
		} finally {
			await first.sock.end(new Error('simulated disconnect'))
		}

		const second = await createGroupSocket(auth)
		try {
			second.sock.ws.emit('CB:receipt', retryReceiptNode(msgId))
			await waitForAck(second.transport, msgId)

			const resent = (await sentNodes(second.transport)).filter(
				node => node.tag === 'message' && node.attrs.id === msgId
			)
			expect(resent).toHaveLength(0)
		} finally {
			await second.sock.end(new Error('test complete'))
		}
	})

	it('never crosses cached group messages between two accounts even if they accidentally share one scope object', async () => {
		const authA = createAuthState('100000000001:1@s.whatsapp.net', '100000000002:1@lid')
		const authB = createAuthState('300000000001:1@s.whatsapp.net', '300000000002:1@lid')
		const accidentallySharedScope = {}
		const msgId = 'cross-account-msg'

		const sockA = await createGroupSocket(authA, { groupReconnectScope: accidentallySharedScope })
		const sockB = await createGroupSocket(authB, { groupReconnectScope: accidentallySharedScope })
		try {
			await sockA.sock.relayMessage(
				GROUP_JID,
				{ conversation: 'private to account A' },
				{ messageId: msgId, useCachedGroupMetadata: true, useUserDevicesCache: true }
			)

			sockB.sock.ws.emit('CB:receipt', retryReceiptNode(msgId))
			await waitForAck(sockB.transport, msgId)

			const resentByB = (await sentNodes(sockB.transport)).filter(
				node => node.tag === 'message' && node.attrs.id === msgId
			)
			expect(resentByB).toHaveLength(0)
		} finally {
			await sockA.sock.end(new Error('test complete'))
			await sockB.sock.end(new Error('test complete'))
		}
	})

	it('drops previous pairing group messages if the same phone re-pairs without discarding its scope', async () => {
		const oldPairing = createAuthState('100000000001:1@s.whatsapp.net', '100000000002:1@lid')
		const newPairing = createAuthState('100000000001:2@s.whatsapp.net', '100000000002:2@lid')
		const scope = {}
		const msgId = 'repaired-account-msg'

		const beforeRepair = await createGroupSocket(oldPairing, { groupReconnectScope: scope })
		try {
			await beforeRepair.sock.relayMessage(
				GROUP_JID,
				{ conversation: 'old pairing secret' },
				{ messageId: msgId, useCachedGroupMetadata: true, useUserDevicesCache: true }
			)
		} finally {
			await beforeRepair.sock.end(new Error('logged out'))
		}

		const afterRepair = await createGroupSocket(newPairing, { groupReconnectScope: scope })
		try {
			afterRepair.sock.ws.emit('CB:receipt', retryReceiptNode(msgId))
			await waitForAck(afterRepair.transport, msgId)

			const resent = (await sentNodes(afterRepair.transport)).filter(
				node => node.tag === 'message' && node.attrs.id === msgId
			)
			expect(resent).toHaveLength(0)
		} finally {
			await afterRepair.sock.end(new Error('test complete'))
		}
	})
})

describe('group distribution acknowledgements', () => {
	const setup = (enabled = true) =>
		createGroupSocket(createAuthState('100000000001:1@s.whatsapp.net', '100000000002:1@lid'), undefined, enabled)

	it('checks the full device hash once and refreshes membership only on the next send', async () => {
		const { sock, transport } = await setup()
		const updates: unknown[] = []
		sock.ev.on('messages.distribution-mismatch', data => updates.push(data))
		try {
			const id = 'original'
			await sock.relayMessage(GROUP_JID, { conversation: 'hello' }, { messageId: id })
			const first = await sentNodes(transport)
			expect(first.find(node => node.tag === 'message')?.attrs.phash).toBe('2:nSjuVSfU')
			const ack = { tag: 'ack', attrs: { from: GROUP_JID, id, class: 'message', phash: '2:AAAAAAAA' } }
			sock.ws.emit('CB:ack,class:message', { ...ack, attrs: { ...ack.attrs, from: '44@g.us' } })
			expect(updates).toEqual([])
			sock.ws.emit('CB:ack,class:message', ack)
			sock.ws.emit('CB:ack,class:message', ack)
			expect(updates).toEqual([{ key: { remoteJid: GROUP_JID, id, fromMe: true } }])
			expect(transport.sent).toHaveLength(first.length)

			// a quiet group still gets its refresh when the next message is sent much later
			const now = Date.now
			let later = 120_000
			const clock = jest.spyOn(Date, 'now').mockImplementation(() => now() + later)
			const next = sock.relayMessage(GROUP_JID, { conversation: 'next' }, { messageId: 'next' })
			await new Promise(resolve => setImmediate(resolve))
			const iq = (await sentNodes(transport)).find(node => node.tag === 'iq' && node.attrs.xmlns === 'w:g2')
			expect(iq?.attrs).toMatchObject({ type: 'get', to: GROUP_JID })
			sock.ws.emit(`TAG:${iq?.attrs.id}`, {
				tag: 'iq',
				attrs: { type: 'error', id: iq?.attrs.id },
				content: [{ tag: 'error', attrs: { code: '503', text: 'offline' } }]
			})
			await expect(next).rejects.toThrow('offline')
			await sock.relayMessage(GROUP_JID, { conversation: 'third' }, { messageId: 'third' })
			expect((await sentNodes(transport)).filter(node => node.tag === 'message').map(node => node.attrs.id)).toEqual([
				id,
				'third'
			])

			// the failed refresh is still owed, and tried again once the minute is over
			const metadataQueries = async () =>
				(await sentNodes(transport)).filter(node => node.tag === 'iq' && node.attrs.xmlns === 'w:g2').length
			expect(await metadataQueries()).toBe(1)
			later += 61_000
			const retry = sock.relayMessage(GROUP_JID, { conversation: 'fourth' }, { messageId: 'fourth' })
			retry.catch(() => {})
			await new Promise(resolve => setImmediate(resolve))
			expect(await metadataQueries()).toBe(2)
			clock.mockRestore()
		} finally {
			await sock.end(undefined)
		}
	})

	it.each([
		[false, '2:AAAAAAAA', undefined],
		[true, '2:nSjuVSfU', undefined],
		[true, '3:AAAAAAAA', undefined],
		[true, '2:bad', undefined],
		[true, '2:AAAAAAAA', '500'],
		[true, undefined, undefined]
	] as const)('ignores unverified mismatches (enabled %s, hash %s, error %s)', async (enabled, phash, error) => {
		const { sock, transport } = await setup(enabled)
		const handler = jest.fn()
		sock.ev.on('messages.distribution-mismatch', handler)
		try {
			await sock.relayMessage(GROUP_JID, { conversation: 'hello' }, { messageId: 'first' })
			const message = (await sentNodes(transport)).find(node => node.tag === 'message')
			expect(message?.attrs.phash).toBe(enabled ? '2:nSjuVSfU' : undefined)
			sock.ws.emit('CB:ack,class:message', {
				tag: 'ack',
				attrs: { from: GROUP_JID, id: 'first', class: 'message', phash, error }
			})
			expect(handler).not.toHaveBeenCalled()
		} finally {
			await sock.end(undefined)
		}
	})
})
