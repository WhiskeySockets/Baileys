import { jest } from '@jest/globals'
import { EventEmitter } from 'events'
import P from 'pino'
import type { AuthenticationState, CacheStore, SignalDataTypeMap, SocketConfig, WAMessage } from '../../Types'
import type { BinaryNode } from '../../WABinary'

class SyntheticSocket extends EventEmitter {
	sent: Buffer[] = []
	rejectNext = false
	pauseNextSend?: (resume: () => void) => void
	isOpen = true
	isClosed = false
	isClosing = false
	isConnecting = false
	connect() {}
	async close() {
		this.isOpen = false
	}
	send(bytes: Uint8Array, done?: (error?: Error) => void) {
		if (this.rejectNext) {
			this.rejectNext = false
			done?.(new Error('authored transport failure'))
			return false
		}

		let finished = false
		const finish = () => {
			if (finished) return
			finished = true
			this.sent.push(Buffer.from(bytes))
			done?.()
		}

		const pause = this.pauseNextSend
		this.pauseNextSend = undefined
		if (pause) pause(finish)
		else finish()
		return true
	}
}
jest.unstable_mockModule('../../Socket/Client/websocket', () => ({ WebSocketClient: SyntheticSocket }))
const { default: makeWASocket } = await import('../../Socket')
const { DEFAULT_CONNECTION_CONFIG, NOISE_WA_HEADER } = await import('../../Defaults')
const { addTransactionCapability, initAuthCreds } = await import('../../Utils/auth-utils')
const { makeLibSignalRepository } = await import('../../Signal/libsignal')
const { decodeBinaryNode } = await import('../../WABinary')
const { proto } = await import('../../../WAProto/index.js')

// No network or account state: encrypted bytes are an authored fixture and the
// decryptor records its scope before returning the authored plaintext.
it.each([
	[false, true, false, false],
	[true, true, false, false],
	[false, true, false, true],
	[false, false, false, false],
	[false, false, true, false],
	[false, false, true, true]
])(
	'handles status content with offline=%s scope support=%s compound=%s peer=%s',
	async (offline, supported, compound, peerCategory) => {
		const auth: AuthenticationState = {
			creds: {
				...initAuthCreds(),
				me: { id: '100000000001:1@s.whatsapp.net', lid: '100000000002:1@lid', name: 'Synthetic' }
			},
			keys: { get: async () => ({}), set: async () => {} }
		}
		const plaintext = proto.Message.encode({ conversation: 'synthetic status content' }).finish()
		const decrypt = jest.fn<() => Promise<Uint8Array>>().mockResolvedValue(Buffer.concat([plaintext, Buffer.from([1])]))
		const sock = makeWASocket({
			...DEFAULT_CONNECTION_CONFIG,
			auth,
			logger: P({ level: 'silent' }),
			shouldSyncHistoryMessage: () => false,
			makeSignalRepository: (state, logger, lookup) => {
				const repo = makeLibSignalRepository(state, logger, lookup)
				repo.supportsStatusSessions = supported
				repo.decryptMessage = decrypt
				return repo
			}
		})
		const delivered: WAMessage[] = []
		sock.ev.on('messages.upsert', ({ messages }) => delivered.push(...messages))
		sock.ev.emit('connection.update', { receivedPendingNotifications: true })
		const node: BinaryNode = {
			tag: 'status',
			attrs: {
				id: 'synthetic-status',
				from: '120363000000001@g.us',
				participant: '200000000002:2@lid',
				type: 'text',
				t: String(Math.floor(Date.now() / 1000)),
				...(offline ? { offline: '1' } : {}),
				...(peerCategory ? { category: 'peer' } : {})
			},
			content: [
				{ tag: 'meta', attrs: { session_scope: 'status' } },
				{ tag: 'enc', attrs: { type: 'pkmsg', v: '2' }, content: Buffer.from('authored ciphertext') },
				...(compound
					? [{ tag: 'enc', attrs: { type: 'skmsg', v: '2' }, content: Buffer.from('authored failing group') }]
					: [])
			]
		}
		try {
			sock.ws.emit('CB:status', node)
			for (let i = 0; i < 50 && delivered.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 10))
			if (!supported) {
				expect(decrypt).not.toHaveBeenCalled()
				expect(delivered).toHaveLength(0)
				const outgoing: BinaryNode[] = []
				const frames = (sock.ws as unknown as SyntheticSocket).sent
				for (let i = 0; i < frames.length; i++)
					outgoing.push(await decodeBinaryNode(frames[i]!.subarray(i === 0 ? 7 : 3)))
				expect(outgoing).toEqual(
					expect.arrayContaining([
						expect.objectContaining({
							tag: 'ack',
							attrs: expect.objectContaining({ id: 'synthetic-status', class: 'status', error: '488' })
						})
					])
				)
				expect(outgoing.some(node => node.tag === 'receipt')).toBe(false)
				return
			}

			expect(decrypt).toHaveBeenCalledWith(
				expect.objectContaining({ jid: '200000000002:2@lid', sessionScope: 'status' })
			)
			expect(delivered).toHaveLength(1)
			expect(delivered[0]).toMatchObject({
				statusKind: 'group',
				key: { remoteJid: '120363000000001@g.us', participant: '200000000002@lid' },
				message: { conversation: 'synthetic status content' }
			})
			expect(node.tag).toBe('status')
			const frames = (sock.ws as unknown as SyntheticSocket).sent
			const outgoing: BinaryNode[] = []
			for (let i = 0; i < frames.length; i++) {
				const frame = frames[i]!
				// This synthetic socket never handshakes; the first frame has only the Noise introduction.
				outgoing.push(await decodeBinaryNode(frame.subarray(i === 0 ? 7 : 3)))
			}

			expect(outgoing).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						tag: 'receipt',
						attrs: expect.objectContaining({
							id: 'synthetic-status',
							class: 'status',
							...(peerCategory ? { type: 'peer_msg' } : {})
						})
					})
				])
			)
		} finally {
			await sock.end(new Error('synthetic test complete'))
		}
	}
)

it('sends a status-class retry receipt for a legacy personal message envelope', async () => {
	const auth: AuthenticationState = {
		creds: {
			...initAuthCreds(),
			me: { id: '100000000001:1@s.whatsapp.net', lid: '100000000002:1@lid', name: 'Synthetic' },
			account: {
				details: Buffer.from('authored device'),
				accountSignatureKey: Buffer.alloc(32, 1),
				accountSignature: Buffer.alloc(64, 2),
				deviceSignature: Buffer.alloc(64, 3)
			}
		},
		keys: { get: async () => ({}), set: async () => {} }
	}
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		auth,
		logger: P({ level: 'silent' }),
		shouldSyncHistoryMessage: () => false
	})
	await new Promise<void>(resolve => process.nextTick(resolve))
	sock.ev.emit('connection.update', { receivedPendingNotifications: true })
	try {
		await sock.sendRetryRequest({
			tag: 'message',
			attrs: {
				from: 'status@broadcast',
				participant: '200000000002:2@lid',
				id: 'authored-legacy-retry',
				t: '1794700800'
			},
			content: [{ tag: 'enc', attrs: { type: 'msg', v: '2' }, content: Buffer.from('authored ciphertext') }]
		})
		const frames = (sock.ws as unknown as SyntheticSocket).sent
		const outgoing: BinaryNode[] = []
		for (let i = 0; i < frames.length; i++) outgoing.push(await decodeBinaryNode(frames[i]!.subarray(i === 0 ? 7 : 3)))
		expect(outgoing).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					tag: 'receipt',
					attrs: expect.objectContaining({
						id: 'authored-legacy-retry',
						type: 'retry',
						class: 'status',
						to: 'status@broadcast'
					})
				})
			])
		)
	} finally {
		sock.messageRetryManager?.clear()
		await sock.end(new Error('authored retry test complete'))
	}
})

async function groupSendFixture(
	batches: string[][] = [['200000000002@lid']],
	patch?: SocketConfig['patchMessageBeforeSending'],
	onInjected?: () => void
) {
	const rows = new Map<string, unknown>()
	let rejectMemoryWrites = false
	let groupRead = 0
	const auth: AuthenticationState = {
		creds: {
			...initAuthCreds(),
			me: { id: '100000000001:1@s.whatsapp.net', lid: '100000000002:1@lid', name: 'Authored' }
		},
		keys: {
			get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) =>
				Object.fromEntries(ids.filter(id => rows.has(`${type}/${id}`)).map(id => [id, rows.get(`${type}/${id}`)])) as {
					[id: string]: SignalDataTypeMap[T]
				},
			set: async data => {
				if (rejectMemoryWrites && data['sender-key-memory']) throw new Error('authored memory store rejection')
				for (const [type, entries] of Object.entries(data))
					for (const [id, value] of Object.entries(entries)) rows.set(`${type}/${id}`, value)
			}
		}
	}
	const cacheRows = new Map<string, unknown>()
	const cache: CacheStore = {
		get: <T>(key: string) => cacheRows.get(key) as T | undefined,
		set: (key, value) => {
			cacheRows.set(key, value)
		},
		del: key => cacheRows.delete(key),
		flushAll: () => cacheRows.clear()
	}
	for (const jid of new Set(batches.flat())) {
		const user = jid.split('@')[0]!
		await cache.set(jid, [{ user, server: 'lid', device: 2 }])
	}

	const encrypt = jest
		.fn<() => Promise<{ type: 'msg'; ciphertext: Uint8Array }>>()
		.mockResolvedValue({ type: 'msg', ciphertext: Buffer.from('authored distribution') })
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		auth,
		logger: P({ level: 'silent' }),
		userDevicesCache: cache,
		transactionOpts: { maxCommitRetries: 1, delayBetweenTriesMs: 0 },
		patchMessageBeforeSending: patch ?? DEFAULT_CONNECTION_CONFIG.patchMessageBeforeSending,
		cachedGroupMetadata: async () => ({
			id: '120363000000001@g.us',
			subject: 'Authored',
			owner: undefined,
			participants: batches[Math.min(groupRead++, batches.length - 1)]!.map(id => ({ id, admin: null }))
		}),
		makeSignalRepository: (state, logger, lookup) => {
			const repo = makeLibSignalRepository(state, logger, lookup)
			repo.validateSession = async () => ({ exists: true })
			repo.encryptMessage = encrypt
			repo.injectE2ESession = async () => {
				onInjected?.()
			}

			repo.encryptGroupMessage = async () => ({
				ciphertext: Buffer.from('authored group'),
				senderKeyDistributionMessage: Buffer.from('authored sender key')
			})
			return repo
		}
	})
	await new Promise<void>(resolve => process.nextTick(resolve))
	sock.ev.emit('connection.update', { receivedPendingNotifications: true })
	const transport = sock.ws as unknown as SyntheticSocket
	const group = '120363000000001@g.us'
	return {
		rows,
		sock,
		encrypt,
		transport,
		group,
		rejectMemory: (value: boolean) => {
			rejectMemoryWrites = value
		}
	}
}

it('excludes the sending device from a cached group roster and keeps its siblings', async () => {
	const { sock, group, rows, transport } = await groupSendFixture([['100000000002@lid', '200000000002@lid']])
	try {
		await sock.userDevicesCache.set(
			'100000000002@lid',
			[0, 1, 2].map(device => ({ user: '100000000002', server: 'lid', device }))
		)
		await sock.relayMessage(
			group,
			{ conversation: 'group message' },
			{
				messageId: 'cached-roster',
				useCachedGroupMetadata: true,
				useUserDevicesCache: true
			}
		)
		const message = (await sentNodes(transport)).find(node => node.attrs.id === 'cached-roster')!
		const participants = (message.content as BinaryNode[]).find(node => node.tag === 'participants')!
		const expected = ['100000000002@lid', '100000000002:2@lid', '200000000002:2@lid'].sort()
		expect((participants.content as BinaryNode[]).map(node => node.attrs.jid).sort()).toEqual(expected)
		expect(Object.keys(rows.get(`sender-key-memory/${group}`) as object).sort()).toEqual(expected)
	} finally {
		await sock.end(undefined)
	}
})

it('records sender-key delivery only after transport succeeds', async () => {
	const { rows, sock, encrypt, transport, group, rejectMemory } = await groupSendFixture()
	const device = '200000000002:2@lid'
	try {
		transport.rejectNext = true
		await expect(
			sock.relayMessage(
				group,
				{ conversation: 'authored group message' },
				{ messageId: 'authored-failed', useCachedGroupMetadata: true, useUserDevicesCache: true }
			)
		).rejects.toThrow('authored transport failure')
		expect(rows.has(`sender-key-memory/${group}`)).toBe(false)
		await sock.relayMessage(
			group,
			{ conversation: 'authored group message' },
			{ messageId: 'authored-sent', useCachedGroupMetadata: true, useUserDevicesCache: true }
		)
		expect(encrypt).toHaveBeenCalledTimes(2)
		expect(rows.get(`sender-key-memory/${group}`)).toEqual({ [device]: true })
		rows.delete(`sender-key-memory/${group}`)
		rejectMemory(true)
		expect(
			await sock.relayMessage(
				group,
				{ conversation: 'authored accepted transport' },
				{ messageId: 'authored-cache-rejection', useCachedGroupMetadata: true, useUserDevicesCache: true }
			)
		).toBe('authored-cache-rejection')
		expect(rows.has(`sender-key-memory/${group}`)).toBe(false)
		rejectMemory(false)
	} finally {
		sock.messageRetryManager?.clear()
		await sock.end(new Error('authored send test complete'))
	}
})

it.each(['distribution', 'transport'] as const)(
	'keeps the saved sender-key list unchanged when the %s of a group send fails',
	async step => {
		let failDistribution = step === 'distribution'
		const { rows, sock, transport, encrypt, group } = await groupSendFixture(
			[['200000000002@lid', '300000000003@lid']],
			msg => {
				if (failDistribution && msg.senderKeyDistributionMessage) throw new Error('authored distribution failure')
				return msg
			}
		)
		const row = `sender-key-memory/${group}`
		const saved = Object.freeze({ '200000000002:2@lid': true })
		rows.set(row, saved)
		const send = (messageId: string) =>
			sock.relayMessage(
				group,
				{ conversation: 'authored group message' },
				{ messageId, useCachedGroupMetadata: true, useUserDevicesCache: true }
			)
		try {
			transport.rejectNext = step === 'transport'
			// a message is still sent when a device could not be given the key
			if (failDistribution) await send('authored-failed')
			else await expect(send('authored-failed')).rejects.toThrow('authored transport failure')
			expect(rows.get(row)).toBe(saved)
			expect(saved).toEqual({ '200000000002:2@lid': true })

			failDistribution = false
			encrypt.mockClear()
			await send('authored-sent')
			expect(encrypt).toHaveBeenCalledTimes(1)
			expect(rows.get(row)).toEqual({ '200000000002:2@lid': true, '300000000003:2@lid': true })
		} finally {
			sock.messageRetryManager?.clear()
			await sock.end(new Error('authored failed send test complete'))
		}
	}
)

it('gives a new device the key in the second of two simultaneous group sends when the first one fails', async () => {
	const { rows, sock, transport, encrypt, group } = await groupSendFixture([['200000000002@lid', '300000000003@lid']])
	rows.set(`sender-key-memory/${group}`, { '200000000002:2@lid': true })
	try {
		transport.rejectNext = true
		const results = await Promise.allSettled(
			['first', 'second'].map(messageId =>
				sock.relayMessage(
					group,
					{ conversation: 'authored simultaneous send' },
					{ messageId, useCachedGroupMetadata: true, useUserDevicesCache: true }
				)
			)
		)
		expect(results.map(({ status }) => status)).toEqual(['rejected', 'fulfilled'])
		expect(encrypt).toHaveBeenCalledTimes(2)
		const second = (await sentNodes(transport)).find(node => node.attrs.id === 'second')!
		const participants = (second.content as BinaryNode[]).find(node => node.tag === 'participants')!
		expect((participants.content as BinaryNode[]).map(node => node.attrs.jid)).toEqual(['300000000003:2@lid'])
	} finally {
		sock.messageRetryManager?.clear()
		await sock.end(new Error('authored simultaneous send test complete'))
	}
})

it('merges delivery markers from concurrent group sends without dropping either device', async () => {
	const { rows, sock, group } = await groupSendFixture([['200000000002@lid'], ['300000000003@lid']])
	try {
		await Promise.all(
			['first', 'second'].map(messageId =>
				sock.relayMessage(
					group,
					{ conversation: 'authored concurrent send' },
					{ messageId, useCachedGroupMetadata: true, useUserDevicesCache: true }
				)
			)
		)
		expect(rows.get(`sender-key-memory/${group}`)).toEqual({ '200000000002:2@lid': true, '300000000003:2@lid': true })
	} finally {
		sock.messageRetryManager?.clear()
		await sock.end(new Error('authored concurrency test complete'))
	}
})

it('keeps group transport in sender-chain order while the first distribution is patched', async () => {
	let enter!: () => void,
		release!: () => void,
		distributions = 0
	const entered = new Promise<void>(resolve => {
		enter = resolve
	})
	const gate = new Promise<void>(resolve => {
		release = resolve
	})
	const { sock, group, transport } = await groupSendFixture(undefined, async msg => {
		if (msg.senderKeyDistributionMessage && ++distributions === 1) {
			enter()
			await gate
		}

		return msg
	})
	const options = { useCachedGroupMetadata: true, useUserDevicesCache: true }
	const first = sock.relayMessage(
		group,
		{ conversation: 'authored first' },
		{ ...options, messageId: 'authored-first' }
	)
	let second: ReturnType<typeof sock.relayMessage> | undefined
	try {
		await entered
		second = sock.relayMessage(group, { conversation: 'authored second' }, { ...options, messageId: 'authored-second' })
		await new Promise<void>(resolve => setImmediate(resolve))
		expect(transport.sent).toHaveLength(0)
		release()
		await Promise.all([first, second])
		const sent = await Promise.all(transport.sent.map((frame, i) => decodeBinaryNode(frame.subarray(i === 0 ? 7 : 3))))
		expect(sent.filter(node => node.tag === 'message').map(node => node.attrs.id)).toEqual([
			'authored-first',
			'authored-second'
		])
	} finally {
		release()
		await Promise.allSettled([first, ...(second ? [second] : [])])
		await sock.end(new Error('authored group ordering complete'))
	}
})

it('uses the decryption-time status mode when retrying after the mode changes', async () => {
	let mode: 0 | 3 = 3
	const getMode = jest.fn(() => mode)
	const validate = jest
		.fn<(jid: string, scope?: 'status') => Promise<{ exists: boolean }>>()
		.mockResolvedValue({ exists: false })
	const remove = jest.fn<(jids: string[], scope?: 'status' | 'default') => Promise<void>>().mockResolvedValue(undefined)
	const decrypt = jest.fn<() => Promise<Uint8Array>>().mockImplementation(async () => {
		mode = 0
		throw new Error('authored decryption failure')
	})
	const auth: AuthenticationState = {
		creds: {
			...initAuthCreds(),
			me: { id: '100000000001:1@s.whatsapp.net', lid: '100000000002:1@lid', name: 'Authored' },
			account: {
				details: Buffer.from('authored'),
				accountSignatureKey: Buffer.alloc(32, 1),
				accountSignature: Buffer.alloc(64, 2),
				deviceSignature: Buffer.alloc(64, 3)
			}
		},
		keys: { get: async () => ({}), set: async () => {} }
	}
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		auth,
		logger: P({ level: 'silent' }),
		getStatusSessionMode: getMode,
		retryRequestDelayMs: 0,
		shouldSyncHistoryMessage: () => false,
		makeSignalRepository: (state, logger, lookup) => {
			const repo = makeLibSignalRepository(state, logger, lookup)
			repo.decryptMessage = decrypt
			repo.validateSession = validate
			repo.deleteSession = remove
			return repo
		}
	})
	await new Promise<void>(resolve => process.nextTick(resolve))
	sock.ev.emit('connection.update', { receivedPendingNotifications: true })
	const id = 'authored-mode-change'
	sock.messageRetryManager!.incrementRetryCount({
		remoteJid: 'status@broadcast',
		id,
		fromMe: false,
		participant: '200000000002:2@lid'
	})
	try {
		sock.ws.emit('CB:status', {
			tag: 'status',
			attrs: {
				id,
				from: 'status@broadcast',
				participant: '200000000002:2@lid',
				type: 'text',
				t: String(Math.floor(Date.now() / 1000))
			},
			content: [{ tag: 'enc', attrs: { type: 'msg', v: '2' }, content: Buffer.from('authored ciphertext') }]
		})
		for (let i = 0; i < 50 && remove.mock.calls.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 10))
		expect(decrypt).toHaveBeenCalledWith(expect.objectContaining({ sessionScope: 'status' }))
		expect(validate).toHaveBeenCalledWith('200000000002:2@lid', 'status')
		expect(remove).toHaveBeenCalledWith(['200000000002:2@lid'], 'status')
		expect(getMode).toHaveBeenCalledTimes(1)
	} finally {
		sock.messageRetryManager?.clear()
		await sock.end(new Error('authored mode-change complete'))
	}
})

async function retryTestSocket(overrides: Partial<SocketConfig>) {
	const auth: AuthenticationState = {
		creds: {
			...initAuthCreds(),
			me: { id: '100000000001:1@s.whatsapp.net', lid: '100000000002:1@lid', name: 'Authored' },
			account: {
				details: Buffer.from('authored'),
				accountSignatureKey: Buffer.alloc(32, 1),
				accountSignature: Buffer.alloc(64, 2),
				deviceSignature: Buffer.alloc(64, 3)
			}
		},
		keys: { get: async () => ({}), set: async () => {} }
	}
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		auth,
		logger: P({ level: 'silent' }),
		retryRequestDelayMs: 0,
		shouldSyncHistoryMessage: () => false,
		...overrides
	})
	await new Promise<void>(resolve => process.nextTick(resolve))
	sock.ev.emit('connection.update', { receivedPendingNotifications: true })
	return sock
}

async function sentNodes(transport: SyntheticSocket) {
	return Promise.all(
		transport.sent.map(frame =>
			decodeBinaryNode(frame.subarray(frame.subarray(0, 4).equals(Buffer.from(NOISE_WA_HEADER)) ? 7 : 3))
		)
	)
}

it('shares retry cooldown across phone and linked aliases while keeping scopes separate', async () => {
	const validate = jest.fn<() => Promise<{ exists: boolean }>>().mockResolvedValue({ exists: true })
	const remove = jest.fn<(jids: string[], scope?: 'status' | 'default') => Promise<void>>().mockResolvedValue(undefined)
	let repository: ReturnType<typeof makeLibSignalRepository> | undefined
	const sock = await retryTestSocket({
		makeSignalRepository: (state, logger, lookup) => {
			const repo = makeLibSignalRepository(state, logger, lookup)
			repo.validateSession = validate
			repo.deleteSession = remove
			repository = repo
			return repo
		}
	})
	const pn = '200000000002:2@s.whatsapp.net',
		lid = '300000000003:2@lid'
	validate.mockImplementation(async () => {
		await repository!.lidMapping.storeLIDPNMappings([{ pn, lid }])
		return { exists: true }
	})
	try {
		for (const [id, participant, scoped] of [
			['authored-alias-pn', pn, true],
			['authored-alias-lid', lid, true],
			['authored-alias-chat', pn, false]
		] as const) {
			sock.messageRetryManager!.incrementRetryCount({
				remoteJid: scoped ? 'status@broadcast' : participant,
				id,
				fromMe: false,
				participant
			})
			await sock.sendRetryRequest({
				tag: scoped ? 'status' : 'message',
				attrs: {
					id,
					from: scoped ? 'status@broadcast' : participant,
					participant,
					t: String(Math.floor(Date.now() / 1000))
				},
				content: [
					...(scoped ? [{ tag: 'meta', attrs: { session_scope: 'status' } }] : []),
					{ tag: 'enc', attrs: { type: 'msg', v: '2' }, content: Buffer.from('authored') }
				]
			})
		}

		expect(remove.mock.calls.map(call => call[1])).toEqual(['status', 'default'])
	} finally {
		sock.messageRetryManager?.clear()
		await sock.end(new Error('authored alias cooldown complete'))
	}
})

it('keeps a decoded group publication kind when a later child forces retry', async () => {
	const encoded = proto.Message.encode({
		groupStatusMessageV2: { message: { conversation: 'authored group publication' } }
	}).finish()
	const sock = await retryTestSocket({
		makeSignalRepository: (state, logger, lookup) => {
			const repo = makeLibSignalRepository(state, logger, lookup)
			repo.decryptMessage = async () => Buffer.concat([encoded, Buffer.from([1])])
			repo.decryptGroupMessage = async () => {
				throw new Error('authored later group failure')
			}

			return repo
		}
	})
	const transport = sock.ws as unknown as SyntheticSocket
	try {
		sock.ws.emit('CB:message', {
			tag: 'message',
			attrs: {
				id: 'authored-group-kind',
				from: '120363000000001@g.us',
				participant: '200000000002:2@lid',
				type: 'text',
				t: String(Math.floor(Date.now() / 1000))
			},
			content: [
				{ tag: 'enc', attrs: { type: 'pkmsg', v: '2' }, content: Buffer.from('authored') },
				{ tag: 'enc', attrs: { type: 'skmsg', v: '2' }, content: Buffer.from('authored later failure') }
			]
		})
		for (let i = 0; i < 50 && transport.sent.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 10))
		const outgoing = await sentNodes(transport)
		expect(outgoing).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					tag: 'receipt',
					attrs: expect.objectContaining({ id: 'authored-group-kind', type: 'retry', class: 'status' })
				})
			])
		)
	} finally {
		sock.messageRetryManager?.clear()
		await sock.end(new Error('authored decoded-kind complete'))
	}
})

it.each([
	['only the retry receipt, with its reason', false],
	['a plain ack when the retry limit is reached', true]
])('answers a group message without a sender key with %s', async (_, limitReached) => {
	// a real skmsg from a throwaway sender whose key we never received
	const senderKeys = new Map<string, unknown>()
	const logger = P({ level: 'silent' })
	const keys = addTransactionCapability(
		{
			get: async (type, ids) => Object.fromEntries(ids.map(id => [id, senderKeys.get(`${type}/${id}`)])) as never,
			set: async data => {
				for (const [type, rows] of Object.entries(data))
					for (const [id, row] of Object.entries(rows)) senderKeys.set(`${type}/${id}`, row)
			}
		},
		logger,
		{ maxCommitRetries: 1, delayBetweenTriesMs: 1 }
	)
	const sender = makeLibSignalRepository({ creds: initAuthCreds(), keys }, logger)
	const { ciphertext: authoredSkmsg } = await sender.encryptGroupMessage({
		group: '120363000000001@g.us',
		meId: '200000000002:2@lid',
		data: Buffer.from('authored')
	})
	const sock = await retryTestSocket({})
	const transport = sock.ws as unknown as SyntheticSocket
	const id = 'authored-missing-sender-key'
	if (limitReached)
		while (
			sock.messageRetryManager!.tryIncrement({
				remoteJid: '120363000000001@g.us',
				id,
				fromMe: false,
				participant: '200000000002:2@lid'
			}).proceed
		);
	const delivered: WAMessage[] = []
	sock.ev.on('messages.upsert', ({ messages }) => delivered.push(...messages))
	try {
		sock.ws.emit('CB:message', {
			tag: 'message',
			attrs: {
				id,
				from: '120363000000001@g.us',
				participant: '200000000002:2@lid',
				type: 'text',
				t: String(Math.floor(Date.now() / 1000))
			},
			content: [{ tag: 'enc', attrs: { type: 'skmsg', v: '2' }, content: authoredSkmsg }]
		})
		// the stub is emitted after the stanza was answered
		for (let i = 0; i < 100 && !delivered.length; i++) await new Promise(resolve => setTimeout(resolve, 10))
		expect(delivered[0]?.messageStubParameters).toEqual(['no sender key record'])
		const answers = (await sentNodes(transport)).filter(node => node.attrs.id === id)
		expect(answers).toHaveLength(1)
		if (limitReached) {
			expect(answers[0]).toMatchObject({ tag: 'ack', attrs: { class: 'message' } })
			expect(answers[0]!.attrs.error).toBeUndefined()
		} else {
			expect(answers[0]).toMatchObject({ tag: 'receipt', attrs: { type: 'retry', participant: '200000000002:2@lid' } })
			expect((answers[0]!.content as BinaryNode[])[0]).toMatchObject({
				tag: 'retry',
				attrs: { count: '1', error: '1' }
			})
		}
	} finally {
		sock.messageRetryManager?.clear()
		await sock.end(new Error('authored missing sender key complete'))
	}
})

it.each([
	['a group author', { remoteJid: '120363000000001@g.us', participant: '200000000002:2@lid' }, '200000000002@lid'],
	['a hosted author', { remoteJid: 'status@broadcast', participant: '200000000002:99@hosted.lid' }, '200000000002@lid'],
	['our own message', { remoteJid: '120363000000001@g.us', participant: '100000000002:3@lid', fromMe: true }, null],
	['a direct chat', { remoteJid: '200000000002:2@lid' }, null]
])('asks the phone for %s by user, without the device', async (_, partialKey, participant) => {
	const requests: Uint8Array[] = []
	const sock = await retryTestSocket({
		makeSignalRepository: (state, logger, lookup) => {
			const repo = makeLibSignalRepository(state, logger, lookup)
			repo.validateSession = async () => ({ exists: true })
			repo.encryptMessage = async ({ data }) => {
				requests.push(data)
				return { type: 'msg', ciphertext: Buffer.from('authored') }
			}

			return repo
		}
	})
	const key = { id: 'authored-phone-key', fromMe: false, ...partialKey }
	const original = { ...key }
	try {
		await sock.requestPlaceholderResend(key)
		expect(requests).toHaveLength(1)
		const { unpadRandomMax16 } = await import('../../Utils/generics')
		const sent = proto.Message.decode(unpadRandomMax16(requests[0]!))
		const request = (sent.deviceSentMessage?.message ?? sent).protocolMessage?.peerDataOperationRequestMessage
		expect(request?.placeholderMessageResendRequest?.[0]?.messageKey).toMatchObject({
			id: key.id,
			fromMe: key.fromMe,
			remoteJid: key.remoteJid.replace(':2@', '@')
		})
		expect(request?.placeholderMessageResendRequest?.[0]?.messageKey?.participant || null).toBe(participant)
		expect(key).toEqual(original)
	} finally {
		sock.messageRetryManager?.clear()
		await sock.end(new Error('authored phone key complete'))
	}
})

function retryBundleContent(): BinaryNode[] {
	return [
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
}

it('orders a retry marker reset after an in-flight group relay finishes its marker write', async () => {
	let injected!: () => void
	const injection = new Promise<void>(resolve => {
		injected = resolve
	})
	const { sock, rows, transport, group, encrypt } = await groupSendFixture(undefined, undefined, injected)
	rows.set(`sender-key-memory/${group}`, { '400000000004:2@lid': true })
	let release!: () => void, entered!: () => void
	const sending = new Promise<void>(resolve => {
		entered = resolve
	})
	transport.pauseNextSend = resume => {
		release = resume
		entered()
	}

	const first = sock.relayMessage(
		group,
		{ conversation: 'authored in-flight group send' },
		{ messageId: 'authored-in-flight', useCachedGroupMetadata: true, useUserDevicesCache: true }
	)
	try {
		await sending
		// An authored, parser-valid retry bundle is injected by the fixture repository, not live keys.
		sock.ws.emit('CB:receipt', {
			tag: 'receipt',
			attrs: {
				id: 'authored-uncached-retry',
				from: group,
				participant: '200000000002:2@lid',
				type: 'retry',
				t: String(Math.floor(Date.now() / 1000))
			},
			content: retryBundleContent()
		})
		await injection
		await new Promise<void>(resolve => setImmediate(resolve))
		expect(rows.get(`sender-key-memory/${group}`)).toEqual({ '400000000004:2@lid': true })
		release()
		await first
		for (let i = 0; i < 50; i++) {
			if ((await sentNodes(transport)).some(node => node.tag === 'ack' && node.attrs.id === 'authored-uncached-retry'))
				break
			await new Promise(resolve => setTimeout(resolve, 10))
		}

		// the relay marked the requester, then the retry forgot it and left the other device alone
		expect(rows.get(`sender-key-memory/${group}`)).toEqual({ '400000000004:2@lid': true, '200000000002:2@lid': false })
		await sock.relayMessage(
			group,
			{ conversation: 'authored after reset' },
			{ messageId: 'authored-after-reset', useCachedGroupMetadata: true, useUserDevicesCache: true }
		)
		expect(encrypt).toHaveBeenCalledTimes(2)
	} finally {
		release?.()
		await Promise.allSettled([first])
		sock.messageRetryManager?.clear()
		await sock.end(new Error('authored marker reset complete'))
	}
})

it('records only successfully transported distribution recipients', async () => {
	const { sock, rows, group, encrypt } = await groupSendFixture([['200000000002@lid', '300000000003@lid']])
	encrypt.mockRejectedValueOnce(new Error('authored one-device encryption failure'))
	try {
		await sock.relayMessage(
			group,
			{ conversation: 'authored partial distribution' },
			{ messageId: 'authored-partial', useCachedGroupMetadata: true, useUserDevicesCache: true }
		)
		expect(rows.get(`sender-key-memory/${group}`)).toEqual({ '300000000003:2@lid': true })
		await sock.relayMessage(
			group,
			{ conversation: 'authored retry distribution' },
			{ messageId: 'authored-next', useCachedGroupMetadata: true, useUserDevicesCache: true }
		)
		expect(encrypt).toHaveBeenCalledTimes(3)
		expect(rows.get(`sender-key-memory/${group}`)).toEqual({ '200000000002:2@lid': true, '300000000003:2@lid': true })
	} finally {
		sock.messageRetryManager?.clear()
		await sock.end(new Error('authored partial distribution complete'))
	}
})

it('shares the default retry cooldown across incoming and outgoing retries', async () => {
	let repository!: ReturnType<typeof makeLibSignalRepository>
	const remove = jest.fn<(jids: string[], scope?: 'default' | 'status') => Promise<void>>().mockResolvedValue(undefined)
	const sock = await retryTestSocket({
		makeSignalRepository: (state, logger, lookup) => {
			const repo = makeLibSignalRepository(state, logger, lookup)
			repo.validateSession = async () => ({ exists: true })
			repo.deleteSession = remove
			repository = repo
			return repo
		}
	})
	const pn = '200000000002:2@s.whatsapp.net',
		lid = '300000000003:2@lid'
	await repository.lidMapping.storeLIDPNMappings([{ pn, lid }])
	try {
		sock.messageRetryManager!.incrementRetryCount({ remoteJid: pn, id: 'authored-incoming-chat', fromMe: false })
		await sock.sendRetryRequest({
			tag: 'message',
			attrs: { id: 'authored-incoming-chat', from: pn, t: String(Math.floor(Date.now() / 1000)) },
			content: [{ tag: 'enc', attrs: { type: 'msg', v: '2' }, content: Buffer.from('authored') }]
		})
		expect(remove).toHaveBeenCalledTimes(1)
		sock.ws.emit('CB:receipt', {
			tag: 'receipt',
			attrs: { id: 'authored-outgoing-chat', from: lid, type: 'retry', t: String(Math.floor(Date.now() / 1000)) },
			content: [{ tag: 'retry', attrs: { count: '2' } }]
		})
		const transport = sock.ws as unknown as SyntheticSocket
		const answered = new Set<string>()
		for (let i = 0; i < 50; i++) {
			// This path fetches a fresh bundle even when the cooldown prevents deletion.
			// Finish its synthetic transport request; no account or remote service is used.
			for (const node of await sentNodes(transport)) {
				if (node.tag === 'iq' && node.attrs.xmlns === 'encrypt' && !answered.has(node.attrs.id!)) {
					answered.add(node.attrs.id!)
					sock.ws.emit(`TAG:${node.attrs.id}`, {
						tag: 'iq',
						attrs: { id: node.attrs.id!, type: 'result' },
						content: [{ tag: 'list', attrs: {}, content: [] }]
					})
				}
			}

			if ((await sentNodes(transport)).some(node => node.tag === 'ack' && node.attrs.id === 'authored-outgoing-chat'))
				break
			await new Promise(resolve => setTimeout(resolve, 10))
		}

		expect(
			(await sentNodes(transport)).some(node => node.tag === 'ack' && node.attrs.id === 'authored-outgoing-chat')
		).toBe(true)
		expect(remove).toHaveBeenCalledTimes(1)
	} finally {
		sock.messageRetryManager?.clear()
		await sock.end(new Error('authored bidirectional cooldown complete'))
	}
})

it.each([
	['unavailable', 'status', 'status@broadcast', 'personal', true, '200000000002:2@lid'],
	['unavailable', 'status', '120363000000001@g.us', 'group', true, '200000000002:2@lid'],
	['unavailable', 'message', '200000000002:2@lid', undefined, true, '200000000002:2@lid'],
	['retry', 'status', 'status@broadcast', 'personal', true, '200000000002:2@lid'],
	['retry', 'status', '120363000000001@g.us', 'group', true, '200000000002:2@lid'],
	['retry', 'message', '200000000002:2@lid', undefined, true, '200000000002:2@lid'],
	['retry', 'status', 'status@broadcast', 'personal', false, '200000000002:2@lid'],
	['retry', 'status', '120363000000001@g.us', 'group', false, '200000000002:2@lid'],
	['retry', 'message', '200000000002:2@lid', undefined, false, '200000000002:2@lid'],
	['retry', 'message', '200000000002:99@hosted', undefined, true, '200000000002:99@hosted'],
	['retry', 'message', '200000000002:99@hosted.lid', undefined, false, '200000000002:99@hosted.lid'],
	['direct', 'status', 'status@broadcast', 'personal', true, '200000000002:99@hosted.lid'],
	['direct', 'message', '200000000002:2@lid', undefined, true, '200000000002:2@lid']
] as const)(
	'preserves %s placeholder context for %s from %s kind=%s with manager=%s participant=%s',
	async (path, tag, from, statusKind, managed, participant) => {
		const id = 'authored-placeholder-publication'
		const rows = new Map<string, unknown>()
		const cache: CacheStore = {
			get: <T>(key: string) => {
				return rows.get(key) as T | undefined
			},
			set: (key, value) => {
				rows.set(key, value)
			},
			del: key => rows.delete(key),
			flushAll: () => rows.clear()
		}
		jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
		let sock: Awaited<ReturnType<typeof retryTestSocket>> | undefined
		let retry: Promise<unknown> | undefined
		try {
			sock = await retryTestSocket({ placeholderResendCache: cache, enableRecentMessageCache: managed })
			const recovered: WAMessage[] = []
			sock.ev.on('messages.upsert', ({ messages }) => recovered.push(...messages))
			const node = {
				tag,
				attrs: { id, from, participant, type: 'text', t: String(Math.floor(Date.now() / 1000)) },
				content: [{ tag: 'unavailable', attrs: {} }]
			} satisfies BinaryNode
			const { decodeMessageNode } = await import('../../Utils/decode-wa-message')
			const { fullMessage: requestMetadata } = decodeMessageNode(
				node,
				sock.authState.creds.me!.id,
				sock.authState.creds.me!.lid!
			)
			const originalMetadata = structuredClone(requestMetadata)
			const expected = { key: { ...requestMetadata.key } }
			const { cleanMessage } = await import('../../Utils/process-message')
			cleanMessage(expected, sock.authState.creds.me!.id, sock.authState.creds.me!.lid!)
			if (path === 'unavailable') sock.ws.emit(`CB:${tag}`, node)
			else if (path === 'direct') retry = sock.requestPlaceholderResend(requestMetadata.key, requestMetadata)
			else {
				retry = sock.sendRetryRequest(node, false, undefined, statusKind)
				if (managed) {
					await retry
					await jest.advanceTimersByTimeAsync(3000)
				}
			}

			for (let attempt = 0; attempt < 50 && ![...rows.values()].some(value => typeof value === 'object'); attempt++)
				await new Promise<void>(resolve => setImmediate(resolve))
			// placeholder entries are keyed by the full identity, with an author-less alias index beside them
			const cached = [...rows.values()].find(value => typeof value === 'object') as Partial<WAMessage> | undefined
			expect(cached).toBeDefined()
			expect(cached?.statusKind).toBe(statusKind)
			expect(cached?.key).toEqual(expected.key)
			expect(requestMetadata).toEqual(originalMetadata)
			const { default: processMessage } = await import('../../Utils/process-message')
			await processMessage(
				{
					key: { remoteJid: '100000000001@s.whatsapp.net', fromMe: true, id: 'authored-pdo-response' },
					message: {
						protocolMessage: {
							type: proto.Message.ProtocolMessage.Type.PEER_DATA_OPERATION_REQUEST_RESPONSE_MESSAGE,
							peerDataOperationRequestResponseMessage: {
								stanzaId: 'authored-pdo',
								peerDataOperationResult: [
									{
										placeholderMessageResendResponse: {
											webMessageInfoBytes: proto.WebMessageInfo.encode({
												key: { remoteJid: from, id, fromMe: false },
												message: { conversation: 'authored recovered content' }
											}).finish()
										}
									}
								]
							}
						}
					}
				},
				{
					shouldProcessHistoryMsg: false,
					placeholderResendCache: cache,
					ev: sock.ev,
					creds: sock.authState.creds,
					keyStore: sock.authState.keys,
					signalRepository: sock.signalRepository,
					options: {},
					getMessage: async () => undefined,
					logger: P({ level: 'silent' })
				}
			)
			sock.ev.flush()
			const message = recovered.find(
				message => message.key.id === id && message.message?.conversation === 'authored recovered content'
			)
			expect(message?.message?.conversation).toBe('authored recovered content')
			expect(message?.statusKind).toBe(statusKind)
			expect(message?.key).toEqual(expected.key)
			expect(requestMetadata).toEqual(originalMetadata)
			expect(rows.size).toBe(0)
		} finally {
			rows.clear()
			try {
				// Drain the known resend delay even when the body has already read
				// and removed the placeholder. Wall-clock timing cannot strand teardown.
				await jest.advanceTimersByTimeAsync(2000)
				await retry
			} finally {
				sock?.messageRetryManager?.clear()
				try {
					await sock?.end(new Error('authored placeholder test complete'))
				} finally {
					jest.useRealTimers()
				}
			}
		}
	}
)

it('relays the same cached group message to two devices that request it independently', async () => {
	const { sock, group, transport } = await groupSendFixture([['200000000002@lid', '300000000003@lid']])
	const id = 'authored-two-recipients'
	const recipients = ['200000000002:2@lid', '300000000003:2@lid']
	try {
		await sock.relayMessage(
			group,
			{ conversation: 'two recipients' },
			{ messageId: id, useCachedGroupMetadata: true, useUserDevicesCache: true }
		)
		for (const [index, participant] of recipients.entries()) {
			sock.ws.emit('CB:receipt', {
				tag: 'receipt',
				attrs: { id, from: group, participant, type: 'retry', t: String(Math.floor(Date.now() / 1000)) },
				content: retryBundleContent()
			})
			for (let i = 0; i < 100; i++) {
				if ((await sentNodes(transport)).filter(n => n.tag === 'ack' && n.attrs.id === id).length > index) break
				await new Promise(resolve => setTimeout(resolve, 10))
			}

			expect(
				(await sentNodes(transport)).filter(n => n.tag === 'message' && n.attrs.id === id).map(n => n.attrs.participant)
			).toEqual([undefined, ...recipients.slice(0, index + 1)])
		}
	} finally {
		await sock.end(new Error('test complete'))
	}
})

it.each([
	['s.whatsapp.net', '100000000001', true],
	['lid', '100000000002', true],
	['s.whatsapp.net', '100000000001', false]
] as const)(
	'respects the status audience on %s for sender %s (included: %s)',
	async (server, sender, includeSender) => {
		const { sock, transport } = await groupSendFixture([])
		const viewer = '200000000002'
		try {
			for (const user of [viewer, sender]) {
				await sock.userDevicesCache.set(
					`${user}@${server}`,
					[0, 1, 2].map(device => ({ user, server, device }))
				)
			}

			const audience = [`${viewer}@${server}`]
			if (includeSender) audience.push(`${sender}@${server}`)
			await sock.relayMessage(
				'status@broadcast',
				{ conversation: 'status' },
				{
					messageId: 'status-audience',
					statusJidList: audience,
					useUserDevicesCache: true
				}
			)
			const message = (await sentNodes(transport)).find(node => node.attrs.id === 'status-audience')!
			const participants = (message.content as BinaryNode[]).find(node => node.tag === 'participants')!
			const expected = [`${viewer}@${server}`, `${viewer}:1@${server}`, `${viewer}:2@${server}`]
			if (includeSender) expected.push(`${sender}@${server}`, `${sender}:2@${server}`)
			expect((participants.content as BinaryNode[]).map(node => node.attrs.jid).sort()).toEqual(expected.sort())
		} finally {
			await sock.end(undefined)
		}
	}
)
