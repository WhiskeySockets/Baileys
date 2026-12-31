import NodeCache from '@cacheable/node-cache'
import { jest } from '@jest/globals'
import P from 'pino'
import { AbstractSocketClient } from '../../Socket/Client/types'
import { deviceCacheKey } from '../../Socket/device-cache'
import type { CacheStore, GroupMetadata, SignalDataSet, SignalKeyStore } from '../../Types'
import { WAMessageAddressingMode } from '../../Types'
import type { ILogger } from '../../Utils/logger'
import {
	type BinaryNode,
	decodeBinaryNode,
	type FullJid,
	getBinaryNodeChild,
	getBinaryNodeChildren,
	jidDecode,
	S_WHATSAPP_NET
} from '../../WABinary'

class FakeSocketClient extends AbstractSocketClient {
	sent: Uint8Array[] = []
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
	send(data: Uint8Array | string, cb?: (err?: Error) => void) {
		this.sent.push(typeof data === 'string' ? Buffer.from(data) : Uint8Array.from(data))
		cb?.()
		return true
	}
}

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeSocket } = await import('../../Socket')
const { initAuthCreds } = await import('../../Utils/auth-utils')
const { unpadRandomMax16 } = await import('../../Utils/generics')
const { proto } = await import('../../../WAProto/index.js')

const decodeSentFrame = async (frame: Uint8Array): Promise<BinaryNode> => {
	for (const introSize of [0, 4]) {
		const length = (frame[introSize]! << 16) | (frame[introSize + 1]! << 8) | frame[introSize + 2]!
		if (length === frame.length - introSize - 3) {
			return decodeBinaryNode(Buffer.from(frame.subarray(introSize + 3)))
		}
	}

	throw new Error('unrecognised frame')
}

const ME_PN = '5511999990000:1@s.whatsapp.net'
const ME_LID = '100000000000000:1@lid'
const ALICE_PN = '5511999990001@s.whatsapp.net'
const ALICE_PN_COMPANION = '5511999990001:2@s.whatsapp.net'
const ALICE_LID = '100000000000001@lid'
const ALICE_LID_COMPANION = '100000000000001:2@lid'
const BOB_PN = '5511999990002@s.whatsapp.net'
const BOB_LID = '100000000000002@lid'
const CAROL_LID = '100000000000003@lid'
const EVE_LID = '100000000000099@lid'
const SAME_DIGITS_AS_ALICE_LID_PN = '100000000000001@s.whatsapp.net'

const GROUP_A = '120363000000000001@g.us'
const GROUP_B = '120363000000000002@g.us'
const GROUP_PN = '120363000000000003@g.us'
const GROUP_COLLISION = '120363000000000004@g.us'

const makeGroup = (
	id: string,
	participants: Array<{ id: string; lid?: string; phoneNumber?: string }>,
	addressingMode: WAMessageAddressingMode = WAMessageAddressingMode.LID
): GroupMetadata => ({
	id,
	owner: undefined,
	subject: id,
	addressingMode,
	participants: participants.map(p => ({ ...p, admin: null }))
})

const signedKey = (tag: string): BinaryNode => ({
	tag,
	attrs: {},
	content: [
		{ tag: 'id', attrs: {}, content: Buffer.from([0, 0, 1]) },
		{ tag: 'value', attrs: {}, content: Buffer.alloc(32, 2) },
		{ tag: 'signature', attrs: {}, content: Buffer.alloc(64, 3) }
	]
})

const keyBundles = (request: BinaryNode): BinaryNode[] =>
	getBinaryNodeChildren(getBinaryNodeChild(request, 'key'), 'user').map(({ attrs }) => ({
		tag: 'user',
		attrs: { jid: attrs.jid! },
		content: [
			{ tag: 'registration', attrs: {}, content: Buffer.from([0, 0, 0, 1]) },
			{ tag: 'identity', attrs: {}, content: Buffer.alloc(32, 1) },
			signedKey('skey'),
			signedKey('key')
		]
	}))

const setup = async (options?: {
	groups?: Record<string, GroupMetadata>
	devicesByUser?: Record<string, FullJid[]>
	initialRows?: Array<[string, unknown]>
	existingSessions?: Set<string>
	/** a store with only get and set */
	withoutList?: boolean
	beforeSessionLookup?: () => Promise<void>
	/** answers requests for the keys of a device */
	withKeyBundles?: boolean
	/** makes listing the groups fail */
	failList?: boolean
	/** makes writes of the store fail while it returns true */
	failWrites?: () => boolean
	logger?: ILogger
}) => {
	const creds = {
		...initAuthCreds(),
		me: { id: ME_PN, lid: ME_LID },
		registered: true
	}

	const rows = new Map<string, unknown>(options?.initialRows ?? [])
	// seed Alice and Bob PN <-> LID mappings
	rows.set('lid-mapping/5511999990001', '100000000000001')
	rows.set('lid-mapping/100000000000001_reverse', '5511999990001')
	rows.set('lid-mapping/5511999990002', '100000000000002')
	rows.set('lid-mapping/100000000000002_reverse', '5511999990002')

	const getCalls: Array<{ type: string; ids: string[] }> = []
	const setCalls: Array<{ type: string; ids: string[] }> = []
	const listCalls: string[] = []

	const keys: SignalKeyStore = {
		get: async (type, ids) => {
			getCalls.push({ type, ids: [...ids] })
			return Object.fromEntries(
				ids.filter(id => rows.has(`${type}/${id}`)).map(id => [id, rows.get(`${type}/${id}`)])
			) as never
		},
		set: async data => {
			if (options?.failWrites?.())
				throw Object.assign(new Error('store is down'), { command: 'what it was told to save' })
			for (const [type, entries] of Object.entries(data)) {
				setCalls.push({ type, ids: Object.keys(entries) })
				for (const [id, value] of Object.entries(entries)) {
					if (value === null || value === undefined) rows.delete(`${type}/${id}`)
					else rows.set(`${type}/${id}`, value)
				}
			}
		},
		list: async function* (type) {
			listCalls.push(type)
			if (options?.failList) throw new Error('store is down')
			const prefix = `${type}/`
			for (const [k, v] of rows.entries()) {
				if (k.startsWith(prefix)) {
					yield [k.slice(prefix.length), v] as never
				}
			}
		}
	}
	if (options?.withoutList) delete keys.list

	const userDevicesCache = new NodeCache({ stdTTL: 300, useClones: false }) as CacheStore
	const defaultDevices: Record<string, FullJid[]> = {
		[ALICE_LID]: [{ user: '100000000000001', server: 'lid', device: 0 }],
		[ALICE_PN]: [{ user: '5511999990001', server: 's.whatsapp.net', device: 0 }],
		[BOB_LID]: [{ user: '100000000000002', server: 'lid', device: 0 }],
		[BOB_PN]: [{ user: '5511999990002', server: 's.whatsapp.net', device: 0 }],
		[CAROL_LID]: [{ user: '100000000000003', server: 'lid', device: 0 }],
		[SAME_DIGITS_AS_ALICE_LID_PN]: [{ user: '100000000000001', server: 's.whatsapp.net', device: 0 }],
		[ME_LID]: [{ user: '100000000000000', server: 'lid', device: 1 }],
		[ME_PN]: [{ user: '5511999990000', server: 's.whatsapp.net', device: 1 }],
		...(options?.devicesByUser ?? {})
	}
	for (const [jid, list] of Object.entries(defaultDevices)) {
		const decoded = jidDecode(jid)!
		await userDevicesCache.set(deviceCacheKey(decoded), list)
	}

	const groups = options?.groups ?? {
		[GROUP_A]: makeGroup(GROUP_A, [
			{ id: ALICE_LID, phoneNumber: ALICE_PN },
			{ id: BOB_LID, phoneNumber: BOB_PN }
		]),
		[GROUP_B]: makeGroup(GROUP_B, [{ id: CAROL_LID }]),
		[GROUP_PN]: makeGroup(
			GROUP_PN,
			[
				{ id: ALICE_PN, lid: ALICE_LID },
				{ id: BOB_PN, lid: BOB_LID }
			],
			WAMessageAddressingMode.PN
		),
		[GROUP_COLLISION]: makeGroup(GROUP_COLLISION, [{ id: SAME_DIGITS_AS_ALICE_LID_PN }], WAMessageAddressingMode.PN)
	}

	const existingSessions = options?.existingSessions
	const skdmsSent: Array<{ jid: string; bytes: Uint8Array }> = []

	const sock = makeSocket({
		...DEFAULT_CONNECTION_CONFIG,
		logger: options?.logger ?? P({ level: 'silent' }),
		markOnlineOnConnect: false,
		userDevicesCache,
		transactionOpts: { maxCommitRetries: 2, delayBetweenTriesMs: 1 },
		cachedGroupMetadata: async jid => groups[jid],
		auth: { creds, keys },
		makeSignalRepository: (auth, logger, pnFromLIDUSync) => {
			const base = DEFAULT_CONNECTION_CONFIG.makeSignalRepository(auth, logger, pnFromLIDUSync)
			return {
				...base,
				validateSession: async jid => {
					await options?.beforeSessionLookup?.()
					return { exists: existingSessions ? existingSessions.has(jid) : false }
				},
				injectE2ESession: async () => {},
				encryptMessage: async ({ jid, data }) => {
					skdmsSent.push({ jid, bytes: new Uint8Array(data) })
					return { type: 'msg', ciphertext: Buffer.from(data) }
				}
			}
		}
	})

	const ws = sock.ws as unknown as FakeSocketClient
	const sentNodes: BinaryNode[] = []
	const answered = new Set<string>()
	let decodedCursor = 0
	const pump = async () => {
		while (decodedCursor < ws.sent.length) {
			sentNodes.push(await decodeSentFrame(ws.sent[decodedCursor++]!))
		}

		for (const node of sentNodes) {
			const id = node.attrs.id
			if (node.tag !== 'iq' || !id || answered.has(id)) continue
			answered.add(id)
			sock.ws.emit(`TAG:${id}`, {
				tag: 'iq',
				attrs: { from: S_WHATSAPP_NET, id, type: 'result' },
				content: [{ tag: 'list', attrs: {}, content: options?.withKeyBundles ? keyBundles(node) : [] }]
			})
		}
	}

	let stopped = false
	const responder = (async () => {
		while (!stopped) {
			await pump()
			await new Promise(resolve => setTimeout(resolve, 2))
		}
	})()

	const [handleNotification] = sock.ws.listeners('CB:notification') as ((node: BinaryNode) => Promise<void>)[]

	const waitForAck = async (stanzaId: string) => {
		for (let i = 0; i < 60; i++) {
			await pump()
			if (sentNodes.some(n => n.tag === 'ack' && n.attrs.id === stanzaId)) {
				return
			}

			await new Promise(r => setTimeout(r, 10))
		}

		throw new Error(`timed out waiting for ack of ${stanzaId}`)
	}

	const receiveNotification = async (node: BinaryNode) => {
		await handleNotification!(node)
		if (node.attrs.id) {
			await waitForAck(node.attrs.id)
		}

		await pump()
	}

	const senderKeyIdsForGroup = (groupJid: string) =>
		[...rows.keys()].filter(k => k.startsWith(`sender-key/${groupJid}::`))

	return {
		sock,
		keys,
		groups,
		rows,
		userDevicesCache,
		skdmsSent,
		getCalls,
		setCalls,
		listCalls,
		receiveNotification,
		senderKeyIdsForGroup,
		sentMessages: async () => {
			await pump()
			return sentNodes.filter(n => n.tag === 'message')
		},
		end: async () => {
			stopped = true
			await responder
			await sock.end(undefined)
			await new Promise(r => setImmediate(r))
		}
	}
}

/** the sender key in a message for one device, which has random padding */
const distributedKey = (bytes: Uint8Array) => {
	const message = proto.Message.decode(unpadRandomMax16(bytes))
	const distribution = message.senderKeyDistributionMessage!.axolotlSenderKeyDistributionMessage!
	// the first byte is the version
	const { id, iteration, chainKey, signingKey } = proto.SenderKeyDistributionMessage.decode(distribution.subarray(1))
	return { id, iteration, chainKey: Buffer.from(chainKey!), signingKey: Buffer.from(signingKey!) }
}

describe('group sender key rotation (#2297)', () => {
	it('gives everyone the new key when our stored one is damaged', async () => {
		const client = await setup()
		try {
			await client.sock.relayMessage(GROUP_A, { conversation: 'msg 1' }, { messageId: 'A1' })
			const [oldKey] = client.skdmsSent
			const holders = Object.freeze(client.rows.get(`sender-key-memory/${GROUP_A}`))
			const saved: SignalDataSet[] = []
			const save = client.keys.set
			client.keys.set = async data => {
				saved.push(data)
				await save(data)
			}

			client.skdmsSent.length = 0
			const [senderKeyId] = client.senderKeyIdsForGroup(GROUP_A)
			client.rows.set(senderKeyId!, Buffer.from('{"trunc'))

			await client.sock.relayMessage(GROUP_A, { conversation: 'msg 2' }, { messageId: 'A2' })
			expect(client.skdmsSent.map(({ jid }) => jid).sort()).toEqual([ALICE_LID, BOB_LID])
			expect(holders).toEqual({ [ALICE_LID]: true, [BOB_LID]: true })
			const replacements = saved.filter(data => data['sender-key'])
			expect(replacements).toHaveLength(1)
			expect(replacements[0]?.['sender-key-memory']).toEqual({ [GROUP_A]: null })
			const [forAlice, forBob] = client.skdmsSent.map(({ bytes }) => distributedKey(bytes))
			expect(forAlice).toEqual(forBob)
			expect(forAlice!.signingKey).not.toEqual(distributedKey(oldKey!.bytes).signingKey)
			expect(client.rows.get(`sender-key-memory/${GROUP_A}`)).toEqual({ [ALICE_LID]: true, [BOB_LID]: true })

			client.skdmsSent.length = 0
			await client.sock.relayMessage(GROUP_A, { conversation: 'msg 3' }, { messageId: 'A3' })
			expect(client.skdmsSent).toEqual([])
		} finally {
			await client.end()
		}
	})

	it('defers replacement during a single-device resend until the next group message', async () => {
		const client = await setup()
		try {
			await client.sock.relayMessage(GROUP_A, { conversation: 'msg 1' }, { messageId: 'A1' })
			const [senderKeyId] = client.senderKeyIdsForGroup(GROUP_A)
			client.rows.set(senderKeyId!, Buffer.from('{"trunc'))
			client.skdmsSent.length = 0
			await client.sock.relayMessage(
				GROUP_A,
				{ conversation: 'msg 1' },
				{ messageId: 'A1', participant: { jid: ALICE_LID, count: 1 } }
			)
			// they may have left the group since, and nothing would remember that they have the new key
			expect(client.skdmsSent.map(({ jid }) => jid)).toEqual([ALICE_LID])
			expect(client.rows.get(senderKeyId!)).toEqual(Buffer.from('{"trunc'))
			const resent = proto.Message.decode(unpadRandomMax16(client.skdmsSent[0]!.bytes))
			expect(resent.conversation).toBe('msg 1')
			expect(resent.senderKeyDistributionMessage).toBeFalsy()

			client.skdmsSent.length = 0
			await client.sock.relayMessage(GROUP_A, { conversation: 'msg 2' }, { messageId: 'A2' })
			expect(client.skdmsSent.map(({ jid }) => jid).sort()).toEqual([ALICE_LID, BOB_LID])
		} finally {
			await client.end()
		}
	})

	it('sends nothing and keeps the holders when saving a replacement fails', async () => {
		let fail = false
		const client = await setup({ failWrites: () => fail })
		try {
			const send = (messageId: string) => client.sock.relayMessage(GROUP_A, { conversation: messageId }, { messageId })
			await send('A1')
			const [id] = client.senderKeyIdsForGroup(GROUP_A)
			const damaged = Buffer.from('{"trunc')
			client.rows.set(id!, damaged)
			client.skdmsSent.length = 0
			fail = true
			await expect(send('A2')).rejects.toThrow('store is down')
			expect(client.rows.get(id!)).toBe(damaged)
			expect(client.rows.get(`sender-key-memory/${GROUP_A}`)).toEqual({ [ALICE_LID]: true, [BOB_LID]: true })
			expect(client.skdmsSent).toEqual([])
			expect((await client.sentMessages()).map(node => node.attrs.id)).toEqual(['A1'])
			fail = false
			await send('A3')
			expect(client.skdmsSent.map(({ jid }) => jid).sort()).toEqual([ALICE_LID, BOB_LID])
		} finally {
			await client.end()
		}
	})

	it('rotates group sender key and clears sender-key-memory on primary identity change even without a 1:1 session, leaving other groups untouched', async () => {
		const client = await setup()
		try {
			await client.sock.relayMessage(GROUP_A, { conversation: 'msg 1' }, { messageId: 'A1' })
			await client.sock.relayMessage(GROUP_B, { conversation: 'msg B' }, { messageId: 'B1' })

			const skdmBefore = client.skdmsSent.find(s => s.jid === ALICE_LID)?.bytes
			expect(skdmBefore).toBeDefined()
			expect(client.senderKeyIdsForGroup(GROUP_A).length).toBeGreaterThan(0)
			expect(client.senderKeyIdsForGroup(GROUP_B).length).toBeGreaterThan(0)
			expect(client.rows.get(`sender-key-memory/${GROUP_A}`)).toEqual({
				[ALICE_LID]: true,
				[BOB_LID]: true
			})

			// Online identity change for Alice (no existing 1:1 session)
			await client.receiveNotification({
				tag: 'notification',
				attrs: { id: 'id-notif-1', from: ALICE_PN, lid: ALICE_LID, type: 'encrypt', t: '1700000000' },
				content: [{ tag: 'identity', attrs: {}, content: Buffer.from('new-id') }]
			})

			// GROUP_A rotated & cleared; GROUP_B untouched
			expect(client.rows.get(`sender-key-memory/${GROUP_A}`)).toBeUndefined()
			expect(client.senderKeyIdsForGroup(GROUP_A)).toHaveLength(0)
			expect(client.rows.get(`sender-key-memory/${GROUP_B}`)).toEqual({ [CAROL_LID]: true })
			expect(client.senderKeyIdsForGroup(GROUP_B).length).toBeGreaterThan(0)

			// Online identity change also drops Alice's cached devices
			expect(await client.userDevicesCache.get(deviceCacheKey(jidDecode(ALICE_LID)!))).toBeUndefined()
			expect(await client.userDevicesCache.get(deviceCacheKey(jidDecode(ALICE_PN)!))).toBeUndefined()

			// Restore Alice's device entry and send again: must distribute a brand-new sender key to both Alice and Bob
			await client.userDevicesCache.set(deviceCacheKey(jidDecode(ALICE_LID)!), [
				{ user: '100000000000001', server: 'lid', device: 0 }
			])
			client.skdmsSent.length = 0
			await client.sock.relayMessage(GROUP_A, { conversation: 'msg 2' }, { messageId: 'A2' })

			expect(client.skdmsSent.map(s => s.jid).sort()).toEqual([ALICE_LID, BOB_LID].sort())
			const skdmAfter = client.skdmsSent.find(s => s.jid === ALICE_LID)?.bytes
			expect(skdmAfter).toBeDefined()
			expect(Buffer.from(skdmAfter!).equals(Buffer.from(skdmBefore!))).toBe(false)
		} finally {
			await client.end()
		}
	})

	it('rotates on offline primary identity change when primary device held the key, and rotates companion-only groups only on online identity change', async () => {
		const GROUP_COMPANION_ONLY = '120363000000000009@g.us'
		const client = await setup({
			devicesByUser: {
				[ALICE_LID]: [
					{ user: '100000000000001', server: 'lid', device: 0 },
					{ user: '100000000000001', server: 'lid', device: 2 }
				]
			},
			initialRows: [
				// Stored before socket start: Alice's companion device (2) has key, primary (0) does not
				[`sender-key-memory/${GROUP_B}`, { [ALICE_LID_COMPANION]: true, [CAROL_LID]: true }],
				[`sender-key-memory/${GROUP_COMPANION_ONLY}`, { '100000000000002:3@lid': true, [CAROL_LID]: true }]
			]
		})
		try {
			await client.sock.relayMessage(GROUP_A, { conversation: 'hello' }, { messageId: 'OFF1' })

			// Offline primary identity change for Alice: removes device 0 only
			await client.receiveNotification({
				tag: 'notification',
				attrs: { id: 'id-off-1', from: ALICE_LID, type: 'encrypt', offline: '0', t: '1700000000' },
				content: [{ tag: 'identity', attrs: {}, content: Buffer.from('new-id') }]
			})

			// GROUP_A had Alice primary device 0 -> rotated even though offline
			expect(client.rows.get(`sender-key-memory/${GROUP_A}`)).toBeUndefined()
			expect(client.senderKeyIdsForGroup(GROUP_A)).toHaveLength(0)

			// GROUP_B had only Alice companion device 2 -> untouched on offline primary identity change
			expect(client.rows.get(`sender-key-memory/${GROUP_B}`)).toEqual({
				[ALICE_LID_COMPANION]: true,
				[CAROL_LID]: true
			})

			// Online primary identity change for Bob: removes primary AND companion devices
			await client.receiveNotification({
				tag: 'notification',
				attrs: { id: 'id-on-bob', from: BOB_LID, type: 'encrypt', t: '1700000001' },
				content: [{ tag: 'identity', attrs: {}, content: Buffer.from('bob-new-id') }]
			})
			expect(client.rows.get(`sender-key-memory/${GROUP_COMPANION_ONLY}`)).toBeUndefined()
		} finally {
			await client.end()
		}
	})

	it('matches both LID and PN group forms via lidMapping without colliding on shared digits across domains', async () => {
		const client = await setup()
		try {
			// Send to LID group (GROUP_A), PN group (GROUP_PN), and digit-collision PN group (GROUP_COLLISION)
			await client.sock.relayMessage(GROUP_A, { conversation: 'lid grp' }, { messageId: 'L1' })
			await client.sock.relayMessage(GROUP_PN, { conversation: 'pn grp' }, { messageId: 'P1' })
			await client.sock.relayMessage(GROUP_COLLISION, { conversation: 'other user' }, { messageId: 'C1' })

			// Identity change arrives as Alice's LID only (no PN attr)
			await client.receiveNotification({
				tag: 'notification',
				attrs: { id: 'id-cross-1', from: ALICE_LID, type: 'encrypt', t: '1700000000' },
				content: [{ tag: 'identity', attrs: {}, content: Buffer.from('new-id') }]
			})

			// Both Alice's LID group and PN group rotate
			expect(client.rows.get(`sender-key-memory/${GROUP_A}`)).toBeUndefined()
			expect(client.senderKeyIdsForGroup(GROUP_A)).toHaveLength(0)
			expect(client.rows.get(`sender-key-memory/${GROUP_PN}`)).toBeUndefined()
			expect(client.senderKeyIdsForGroup(GROUP_PN)).toHaveLength(0)

			// Unrelated user whose PN digits equal Alice's LID digits must NOT rotate
			expect(client.rows.get(`sender-key-memory/${GROUP_COLLISION}`)).toEqual({
				[SAME_DIGITS_AS_ALICE_LID_PN]: true
			})
			expect(client.senderKeyIdsForGroup(GROUP_COLLISION).length).toBeGreaterThan(0)
		} finally {
			await client.end()
		}
	})

	it('hydrates the group member index only once across many groups and skips untouched groups on identity change', async () => {
		const initialRows: Array<[string, unknown]> = []
		for (let i = 0; i < 40; i++) {
			const gid = `12036300000000${String(100 + i)}@g.us`
			initialRows.push([
				`sender-key-memory/${gid}`,
				i < 2 ? { [ALICE_LID]: true, [BOB_LID]: true } : { [CAROL_LID]: true }
			])
		}

		const client = await setup({ initialRows })
		try {
			// First identity change for an unrelated user hydrates once and writes nothing
			await client.receiveNotification({
				tag: 'notification',
				attrs: { id: 'id-scale-1', from: EVE_LID, type: 'encrypt', offline: '0', t: '1700000000' },
				content: [{ tag: 'identity', attrs: {}, content: Buffer.from('eve-id') }]
			})
			expect(client.listCalls.filter(t => t === 'sender-key-memory')).toHaveLength(1)
			expect(client.setCalls.filter(c => c.type === 'sender-key-memory')).toHaveLength(0)

			const readsBeforeAlice = client.getCalls.filter(c => c.type === 'sender-key-memory').length

			// Second identity change for Alice reuses the index and touches only her 2 groups
			await client.receiveNotification({
				tag: 'notification',
				attrs: { id: 'id-scale-2', from: ALICE_PN, type: 'encrypt', offline: '0', t: '1700000001' },
				content: [{ tag: 'identity', attrs: {}, content: Buffer.from('alice-id') }]
			})

			expect(client.listCalls.filter(t => t === 'sender-key-memory')).toHaveLength(1)
			const aliceReads = client.getCalls
				.filter(c => c.type === 'sender-key-memory')
				.slice(readsBeforeAlice)
				.flatMap(c => c.ids)
			expect(aliceReads.sort()).toEqual(['12036300000000100@g.us', '12036300000000101@g.us'])
			expect(client.rows.has('sender-key-memory/12036300000000100@g.us')).toBe(false)
			expect(client.rows.has('sender-key-memory/12036300000000101@g.us')).toBe(false)
			expect(client.rows.has('sender-key-memory/12036300000000102@g.us')).toBe(true)
		} finally {
			await client.end()
		}
	})

	it('rotates group sender key when a specific device holding the key is removed, leaving groups without that device untouched', async () => {
		const client = await setup({
			devicesByUser: {
				[ALICE_LID]: [
					{ user: '100000000000001', server: 'lid', device: 0 },
					{ user: '100000000000001', server: 'lid', device: 2 }
				]
			},
			initialRows: [
				// Pre-existing group where only Alice's primary (device 0) held the key, not device 2
				[`sender-key-memory/${GROUP_B}`, { [ALICE_LID]: true, [CAROL_LID]: true }],
				[`sender-key/${GROUP_B}::100000000000000_1::1`, new Uint8Array([1, 2, 3])]
			]
		})
		try {
			await client.sock.relayMessage(GROUP_A, { conversation: 'with companion' }, { messageId: 'DEV1' })

			await client.receiveNotification({
				tag: 'notification',
				attrs: { id: 'dev-rem-1', from: ALICE_PN, lid: ALICE_LID, type: 'devices', t: '1700000000' },
				content: [
					{
						tag: 'remove',
						attrs: { device_hash: '2:hash' },
						content: [{ tag: 'device', attrs: { jid: ALICE_PN_COMPANION } }]
					}
				]
			})

			// GROUP_A had Alice's device 2 -> rotated
			expect(client.rows.get(`sender-key-memory/${GROUP_A}`)).toBeUndefined()
			expect(client.senderKeyIdsForGroup(GROUP_A)).toHaveLength(0)

			// GROUP_B had Alice in the index (device 0 only, not device 2) -> inspected and left untouched
			expect(client.rows.get(`sender-key-memory/${GROUP_B}`)).toEqual({ [ALICE_LID]: true, [CAROL_LID]: true })
			expect(client.senderKeyIdsForGroup(GROUP_B).length).toBeGreaterThan(0)
		} finally {
			await client.end()
		}
	})

	it.each([
		['LID', GROUP_A, ALICE_LID, ALICE_LID_COMPANION, BOB_LID],
		['phone number', GROUP_PN, ALICE_PN, ALICE_PN_COMPANION, BOB_PN]
	])('gives the new key of a %s group to the devices that are left', async (_, group, alice, companion, bob) => {
		const senders: BinaryNode['attrs'][] = [{ from: ALICE_PN }, { from: ALICE_LID }, { from: ALICE_PN, lid: ALICE_LID }]
		for (const attrs of senders) {
			const devicesOf = (user: string, server: FullJid['server']) => [0, 2].map(device => ({ user, server, device }))
			const client = await setup({
				devicesByUser: {
					[ALICE_LID]: devicesOf('100000000000001', 'lid'),
					[ALICE_PN]: devicesOf('5511999990001', 's.whatsapp.net')
				}
			})
			try {
				const receivers = async (messageId: string) => {
					client.skdmsSent.length = 0
					await client.sock.relayMessage(group, { conversation: messageId }, { messageId })
					return client.skdmsSent.map(({ jid }) => jid).sort()
				}

				expect(await receivers('LEFT1')).toEqual([alice, companion, bob].sort())
				const jid = attrs.from === ALICE_PN ? ALICE_PN_COMPANION : ALICE_LID_COMPANION
				await client.receiveNotification({
					tag: 'notification',
					attrs: { id: 'left-1', type: 'devices', t: '1700000000', ...attrs },
					content: [{ tag: 'remove', attrs: {}, content: [{ tag: 'device', attrs: { jid } }] }]
				})
				expect(await receivers('LEFT2')).toEqual([alice, bob].sort())
			} finally {
				await client.end()
			}
		}
	})

	it('rotates group sender key on participant remove, leave, and modify, and skips when removed member held no key', async () => {
		const client = await setup()
		try {
			// 1. remove (participant given as PN, group memory holds LID)
			await client.sock.relayMessage(GROUP_A, { conversation: 'before remove' }, { messageId: 'GP1' })
			await client.sock.relayMessage(GROUP_B, { conversation: 'untouched' }, { messageId: 'GP2' })

			await client.receiveNotification({
				tag: 'notification',
				attrs: { id: 'gp-rem-1', from: GROUP_A, type: 'w:gp2', participant: BOB_LID, t: '1700000000' },
				content: [
					{ tag: 'suspended', attrs: {} },
					{
						tag: 'remove',
						attrs: {},
						content: [{ tag: 'participant', attrs: { jid: ALICE_PN } }]
					}
				]
			})
			expect(client.rows.get(`sender-key-memory/${GROUP_A}`)).toBeUndefined()
			expect(client.senderKeyIdsForGroup(GROUP_A)).toHaveLength(0)

			// 2. remove of someone who never held GROUP_B's key -> untouched
			await client.receiveNotification({
				tag: 'notification',
				attrs: { id: 'gp-rem-2', from: GROUP_B, type: 'w:gp2', participant: CAROL_LID, t: '1700000001' },
				content: [
					{
						tag: 'remove',
						attrs: {},
						content: [{ tag: 'participant', attrs: { jid: EVE_LID } }]
					}
				]
			})
			expect(client.rows.get(`sender-key-memory/${GROUP_B}`)).toEqual({ [CAROL_LID]: true })
			expect(client.senderKeyIdsForGroup(GROUP_B).length).toBeGreaterThan(0)

			// 3. leave (using participant attr when <leave> has no <participant> child)
			await client.sock.relayMessage(GROUP_A, { conversation: 'before leave' }, { messageId: 'GP3' })
			await client.receiveNotification({
				tag: 'notification',
				attrs: { id: 'gp-leave-1', from: GROUP_A, type: 'w:gp2', participant: BOB_LID, t: '1700000002' },
				content: [{ tag: 'leave', attrs: {} }]
			})
			expect(client.rows.get(`sender-key-memory/${GROUP_A}`)).toBeUndefined()
			expect(client.senderKeyIdsForGroup(GROUP_A)).toHaveLength(0)

			// 4. modify (change number) always rotates the group's sender key
			await client.sock.relayMessage(GROUP_A, { conversation: 'before modify' }, { messageId: 'GP4' })
			const messagesBefore = (await client.sentMessages()).filter(m => m.attrs.id === 'GP4')
			expect(
				getBinaryNodeChildren(getBinaryNodeChild(messagesBefore[0], 'participants'), 'to').map(n => n.attrs.jid)
			).toHaveLength(2)

			await client.receiveNotification({
				tag: 'notification',
				attrs: { id: 'gp-mod-1', from: GROUP_A, type: 'w:gp2', t: '1700000003' },
				content: [
					{
						tag: 'modify',
						attrs: {},
						content: [{ tag: 'participant', attrs: { jid: '100000000000888@lid' } }]
					}
				]
			})
			expect(client.rows.get(`sender-key-memory/${GROUP_A}`)).toBeUndefined()
			expect(client.senderKeyIdsForGroup(GROUP_A)).toHaveLength(0)
		} finally {
			await client.end()
		}
	})
	it('keeps the key of a community announcement group and only forgets the member who left', async () => {
		const group = { ...makeGroup(GROUP_A, [{ id: ALICE_LID }, { id: BOB_LID }]), isCommunityAnnounce: true }
		const client = await setup({ groups: { [GROUP_A]: group } })
		try {
			await client.sock.relayMessage(GROUP_A, { conversation: 'before leave' }, { messageId: 'CAG1' })
			const keyIds = client.senderKeyIdsForGroup(GROUP_A)
			expect(keyIds.length).toBeGreaterThan(0)

			await client.receiveNotification({
				tag: 'notification',
				attrs: { id: 'cag-leave-1', from: GROUP_A, type: 'w:gp2', participant: BOB_LID, t: '1700000000' },
				content: [{ tag: 'leave', attrs: {}, content: [{ tag: 'participant', attrs: { jid: BOB_LID } }] }]
			})
			expect(client.rows.get(`sender-key-memory/${GROUP_A}`)).toEqual({ [ALICE_LID]: true })
			expect(client.senderKeyIdsForGroup(GROUP_A)).toEqual(keyIds)
		} finally {
			await client.end()
		}
	})
	const identityChange = (id: string, from: string, offline?: boolean): BinaryNode => ({
		tag: 'notification',
		attrs: { id, from, type: 'encrypt', t: '1700000000', ...(offline ? { offline: '1' } : {}) },
		content: [{ tag: 'identity', attrs: {} }]
	})

	it.each([
		['has no list', { withoutList: true }],
		['fails to list', { failList: true }]
	])('applies an identity change on the next send when the store %s', async (_, store) => {
		const client = await setup({
			...store,
			initialRows: [
				[`sender-key-memory/${GROUP_A}`, { [ALICE_LID]: true, [BOB_LID]: true }],
				[`sender-key-memory/${GROUP_B}`, { [CAROL_LID]: true }]
			]
		})
		try {
			await client.sock.signalRepository.getSenderKeyDistributionMessage({ group: GROUP_A, meId: ME_LID })
			await client.sock.signalRepository.getSenderKeyDistributionMessage({ group: GROUP_B, meId: ME_LID })
			await client.receiveNotification(identityChange('nolist-1', ALICE_LID, true))
			await client.sock.relayMessage(GROUP_A, { conversation: 'after' }, { messageId: 'NL1' })
			await client.sock.relayMessage(GROUP_B, { conversation: 'after' }, { messageId: 'NL2' })

			expect(new Set(client.skdmsSent.map(s => s.jid))).toEqual(new Set([ALICE_LID, BOB_LID]))
		} finally {
			await client.end()
		}
	})

	it('still finds the group after the store failed to save a rotation', async () => {
		let failWrites = false
		const lines: string[] = []
		const logger = P({ level: 'trace' }, { write: line => void lines.push(line) })
		const client = await setup({ failWrites: () => failWrites, logger })
		try {
			await client.sock.relayMessage(GROUP_A, { conversation: 'before' }, { messageId: 'FW1' })
			failWrites = true
			await client.sock.groupSenderKeys.rotateForUser([ALICE_LID])
			await client.receiveNotification({
				tag: 'notification',
				attrs: { id: 'fw-1', from: GROUP_A, type: 'w:gp2', participant: ALICE_LID, t: '1700000000' },
				content: [{ tag: 'leave', attrs: {} }]
			})
			expect(client.rows.get(`sender-key-memory/${GROUP_A}`)).toBeDefined()
			const warnings = lines.map(line => JSON.parse(line)).filter(({ msg }) => /replace our group sender key/.test(msg))
			expect(warnings.map(({ err }) => err.message)).toEqual(['store is down', 'store is down'])
			expect(lines.join()).not.toContain('what it was told to save')

			failWrites = false
			await client.sock.groupSenderKeys.rotateForUser([ALICE_LID])
			expect(client.rows.get(`sender-key-memory/${GROUP_A}`)).toBeUndefined()
		} finally {
			await client.end()
		}
	})

	it('gives everyone the new key when a member leaves while a message is being sent', async () => {
		const client = await setup()
		try {
			await client.sock.relayMessage(GROUP_A, { conversation: 'first' }, { messageId: 'RC1' })
			client.skdmsSent.length = 0

			const rotation = client.sock.groupSenderKeys.rotateForParticipants(GROUP_A, [ALICE_LID])
			await Promise.all([client.sock.sendMessage(GROUP_A, { text: 'second' }), rotation])
			await client.sock.sendMessage(GROUP_A, { text: 'third' })

			expect(client.skdmsSent.map(s => s.jid).sort()).toEqual([ALICE_LID, BOB_LID])
		} finally {
			await client.end()
		}
	})
	it('replaces the key on the next send after a failed rotation', async () => {
		let failWrites = false
		const client = await setup({ failWrites: () => failWrites })
		try {
			await client.sock.relayMessage(GROUP_A, { conversation: 'before' }, { messageId: 'FR1' })
			client.skdmsSent.length = 0
			failWrites = true
			await client.sock.groupSenderKeys.rotateForUser([ALICE_LID])
			failWrites = false

			await client.sock.relayMessage(GROUP_A, { conversation: 'after' }, { messageId: 'FR2' })
			await client.sock.relayMessage(GROUP_A, { conversation: 'later' }, { messageId: 'FR3' })
			// the new key goes out once
			expect(client.skdmsSent.map(s => s.jid).sort()).toEqual([ALICE_LID, BOB_LID])
		} finally {
			await client.end()
		}
	})

	it('replaces the key after a removed device even when the device cache fails', async () => {
		const client = await setup()
		try {
			await client.sock.relayMessage(GROUP_A, { conversation: 'before' }, { messageId: 'DC1' })
			client.userDevicesCache.get = async () => {
				throw new Error('cache is down')
			}

			await client.receiveNotification({
				tag: 'notification',
				attrs: { id: 'dc-1', from: ALICE_LID, type: 'devices', t: '1700000000' },
				content: [{ tag: 'remove', attrs: {}, content: [{ tag: 'device', attrs: { jid: ALICE_LID } }] }]
			})
			expect(client.rows.get(`sender-key-memory/${GROUP_A}`)).toBeUndefined()
		} finally {
			await client.end()
		}
	})
	it('applies a change that came in while the first message to the group was being sent', async () => {
		const client = await setup()
		try {
			const sending = client.sock.relayMessage(GROUP_A, { conversation: 'first' }, { messageId: 'IF1' })
			await client.sock.groupSenderKeys.rotateForUser([ALICE_LID])
			await sending
			client.skdmsSent.length = 0

			await client.sock.relayMessage(GROUP_A, { conversation: 'second' }, { messageId: 'IF2' })
			await client.sock.relayMessage(GROUP_A, { conversation: 'third' }, { messageId: 'IF3' })
			expect(client.skdmsSent.map(s => s.jid).sort()).toEqual([ALICE_LID, BOB_LID])
		} finally {
			await client.end()
		}
	})

	it('finds the group of a changed user once their other address is known', async () => {
		const evePn = '5511999990099@s.whatsapp.net'
		const client = await setup({
			groups: { [GROUP_A]: makeGroup(GROUP_A, [{ id: CAROL_LID }]) },
			initialRows: [[`sender-key-memory/${GROUP_A}`, { [CAROL_LID]: true }]]
		})
		try {
			await client.sock.signalRepository.getSenderKeyDistributionMessage({ group: GROUP_A, meId: ME_LID })
			await client.sock.groupSenderKeys.rotateForUser([evePn])
			await client.sock.relayMessage(GROUP_A, { conversation: 'unknown' }, { messageId: 'UM1' })
			expect(client.skdmsSent).toHaveLength(0)

			await client.sock.signalRepository.lidMapping.storeLIDPNMappings([{ pn: evePn, lid: CAROL_LID }])
			await client.sock.relayMessage(GROUP_A, { conversation: 'known' }, { messageId: 'UM2' })
			await client.sock.relayMessage(GROUP_A, { conversation: 'later' }, { messageId: 'UM3' })
			expect(client.skdmsSent.map(s => s.jid)).toEqual([CAROL_LID])
		} finally {
			await client.end()
		}
	})

	it.each([
		['replaces the key', false, [ALICE_LID, BOB_LID]],
		['forgets the member in a community announcement group', true, []]
	])('%s once the other address of a member who left is known', async (_, isCommunityAnnounce, keyed) => {
		const davePn = '5511999990098@s.whatsapp.net'
		const client = await setup({
			groups: {
				[GROUP_A]: { ...makeGroup(GROUP_A, [{ id: ALICE_LID }, { id: BOB_LID }]), isCommunityAnnounce },
				[GROUP_B]: makeGroup(GROUP_B, [{ id: CAROL_LID }])
			},
			initialRows: [
				[`sender-key-memory/${GROUP_A}`, { [CAROL_LID]: true, [ALICE_LID]: true, [BOB_LID]: true }],
				[`sender-key-memory/${GROUP_B}`, { [CAROL_LID]: true }]
			]
		})
		try {
			await client.sock.signalRepository.getSenderKeyDistributionMessage({ group: GROUP_A, meId: ME_LID })
			await client.sock.signalRepository.getSenderKeyDistributionMessage({ group: GROUP_B, meId: ME_LID })
			await client.sock.relayMessage(GROUP_A, { conversation: 'before' }, { messageId: 'UL1' })
			await client.sock.groupSenderKeys.rotateForParticipants(GROUP_A, [davePn])
			await client.sock.signalRepository.lidMapping.storeLIDPNMappings([{ pn: davePn, lid: CAROL_LID }])
			await client.sock.relayMessage(GROUP_A, { conversation: 'after' }, { messageId: 'UL2' })
			expect(client.skdmsSent.map(s => s.jid).sort()).toEqual(keyed)
			expect(client.rows.get(`sender-key-memory/${GROUP_A}`)).toEqual({ [ALICE_LID]: true, [BOB_LID]: true })

			// the member is still in the other group
			client.skdmsSent.length = 0
			await client.sock.relayMessage(GROUP_B, { conversation: 'other' }, { messageId: 'UL3' })
			expect(client.skdmsSent).toHaveLength(0)
		} finally {
			await client.end()
		}
	})

	it.each([
		['number', '5511999990099', '100000000000003', ['5511999990099:2@s.whatsapp.net']],
		['LID', '100000000000003_reverse', '5511999990099', ['100000000000003:2@lid']]
	])('replaces the key when only the row of the %s of a changed user is stored', async (_, id, value, changed) => {
		const holder = _ === 'number' ? '100000000000003:2@lid' : '5511999990099:2@s.whatsapp.net'
		const client = await setup({
			groups: { [GROUP_A]: makeGroup(GROUP_A, [{ id: BOB_LID }]) },
			initialRows: [
				[`lid-mapping/${id}`, value],
				[`sender-key-memory/${GROUP_A}`, { [holder]: true, [BOB_LID]: true }]
			]
		})
		try {
			await client.sock.signalRepository.getSenderKeyDistributionMessage({ group: GROUP_A, meId: ME_LID })
			await client.sock.groupSenderKeys.rotateForUser(changed, 2)
			await client.sock.relayMessage(GROUP_A, { conversation: 'after' }, { messageId: 'OR1' })
			await client.sock.relayMessage(GROUP_A, { conversation: 'later' }, { messageId: 'OR2' })
			expect(client.skdmsSent.map(s => s.jid)).toEqual([BOB_LID])
			expect(client.rows.get(`sender-key-memory/${GROUP_A}`)).toEqual({ [BOB_LID]: true })
		} finally {
			await client.end()
		}
	})

	it('keeps a key that a message sent after the change already replaced', async () => {
		const client = await setup({
			initialRows: [
				[`sender-key-memory/${GROUP_A}`, { [ALICE_LID]: true, [BOB_LID]: true }],
				[`sender-key-memory/${GROUP_PN}`, { [ALICE_PN]: true, [BOB_PN]: true }]
			]
		})
		try {
			// the first group's turn comes only after the message to the second one
			let release = () => {}

			const blocked = new Promise<void>(resolve => (release = resolve))
			const list = client.keys.list!
			client.keys.list = async function* (type) {
				await blocked
				yield* list(type)
			}

			const rotation = client.sock.groupSenderKeys.rotateForUser([ALICE_LID])
			await new Promise(resolve => setTimeout(resolve, 20))
			await client.sock.relayMessage(GROUP_PN, { conversation: 'during' }, { messageId: 'SW1' })
			release()
			await rotation
			expect(client.rows.get(`sender-key-memory/${GROUP_A}`)).toBeUndefined()
			expect(client.rows.get(`sender-key-memory/${GROUP_PN}`)).toEqual({ [ALICE_PN]: true, [BOB_PN]: true })
			expect(client.senderKeyIdsForGroup(GROUP_PN).length).toBeGreaterThan(0)
		} finally {
			await client.end()
		}
	})

	it('replaces the key when there were too many changes to remember', async () => {
		const client = await setup({
			withoutList: true,
			initialRows: [[`sender-key-memory/${GROUP_A}`, { [ALICE_LID]: true, [BOB_LID]: true }]]
		})
		try {
			const { rotateForUser } = client.sock.groupSenderKeys
			await rotateForUser([ALICE_LID])
			for (let i = 0; i < 5_000; i++) {
				await rotateForUser([`55119${i}@s.whatsapp.net`, `2000${i}@lid`])
			}

			await client.sock.relayMessage(GROUP_A, { conversation: 'after' }, { messageId: 'EV1' })
			expect(client.skdmsSent.map(s => s.jid).sort()).toEqual([ALICE_LID, BOB_LID])
		} finally {
			await client.end()
		}
	})

	it('does not give the new key to a member who left and asks for an older message', async () => {
		const client = await setup()
		const resend = async (id: string) => {
			client.skdmsSent.length = 0
			await client.sock.relayMessage(
				GROUP_A,
				{ conversation: 'older' },
				{ messageId: id, participant: { jid: ALICE_LID, count: 1 } }
			)
			const [sent] = client.skdmsSent
			return !!proto.Message.decode(unpadRandomMax16(sent!.bytes)).senderKeyDistributionMessage
		}

		try {
			await client.sock.relayMessage(GROUP_A, { conversation: 'first' }, { messageId: 'RT1' })
			expect(await resend('RT1')).toBe(true)

			await client.sock.groupSenderKeys.rotateForParticipants(GROUP_A, [ALICE_PN])
			client.groups[GROUP_A] = makeGroup(GROUP_A, [{ id: BOB_LID }])
			await client.sock.relayMessage(GROUP_A, { conversation: 'second' }, { messageId: 'RT2' })
			expect(await resend('RT1')).toBe(false)

			// back in the group
			client.groups[GROUP_A] = makeGroup(GROUP_A, [{ id: ALICE_LID }, { id: BOB_LID }])
			await client.sock.relayMessage(GROUP_A, { conversation: 'third' }, { messageId: 'RT3' })
			expect(await resend('RT3')).toBe(true)
		} finally {
			await client.end()
		}
	})

	describe('for a device that gets the key again with the next message', () => {
		const devicesByUser: Record<string, FullJid[]> = {
			[ALICE_LID]: [
				{ user: '100000000000001', server: 'lid', device: 0 },
				{ user: '100000000000001', server: 'lid', device: 2 }
			]
		}
		const notify = (type: string, content: BinaryNode[], attrs: Record<string, string> = {}): BinaryNode => ({
			tag: 'notification',
			attrs: { id: 'again-1', from: GROUP_A, type, t: '1700000000', ...attrs },
			content
		})
		const participants = (jid: string): BinaryNode[] => [{ tag: 'participant', attrs: { jid } }]

		type Client = Awaited<ReturnType<typeof setup>>
		/** sends a message, and returns the devices that got the key with it and the id of that key */
		const sendAndRead = async (client: Client, messageId: string) => {
			client.skdmsSent.length = 0
			await client.sock.relayMessage(GROUP_A, { conversation: messageId }, { messageId })
			const ids = new Set(client.skdmsSent.map(({ bytes }) => distributedKey(bytes).id))
			expect(ids.size).toBeLessThanOrEqual(1)
			return { to: client.skdmsSent.map(({ jid }) => jid).sort(), keyId: [...ids][0] }
		}

		it.each<[string, string, string, BinaryNode, string[]]>([
			[
				'the member leaves',
				ALICE_LID,
				ALICE_LID,
				notify('w:gp2', [{ tag: 'leave', attrs: {}, content: participants(ALICE_LID) }], { participant: ALICE_LID }),
				[BOB_LID]
			],
			[
				'the member is removed, by phone number',
				ALICE_LID,
				ALICE_PN,
				notify('w:gp2', [{ tag: 'remove', attrs: {}, content: participants(ALICE_PN) }], { participant: BOB_LID }),
				[BOB_LID]
			],
			[
				'the device is removed',
				ALICE_LID_COMPANION,
				ALICE_LID_COMPANION,
				notify(
					'devices',
					[
						{
							tag: 'remove',
							attrs: { device_hash: '2:hash' },
							content: [{ tag: 'device', attrs: { jid: ALICE_LID_COMPANION } }]
						}
					],
					{ from: ALICE_LID }
				),
				[ALICE_LID, BOB_LID]
			],
			[
				'the account gets a new identity',
				ALICE_LID,
				ALICE_LID,
				notify('encrypt', [{ tag: 'identity', attrs: {} }], { from: ALICE_LID, offline: '1' }),
				[ALICE_LID, ALICE_LID_COMPANION, BOB_LID]
			]
		])('makes a new key when %s', async (_, listed, requester, change, remaining) => {
			const client = await setup({ devicesByUser })
			try {
				const first = await sendAndRead(client, 'AG1')
				await client.sock.forgetGroupSenderKey(GROUP_A, requester)
				expect(client.rows.get(`sender-key-memory/${GROUP_A}`)).toMatchObject({ [listed]: false, [BOB_LID]: true })

				await client.receiveNotification(change)
				if (!remaining.includes(ALICE_LID)) client.groups[GROUP_A] = makeGroup(GROUP_A, [{ id: BOB_LID }])
				const second = await sendAndRead(client, 'AG2')
				expect(second.to).toEqual([...remaining].sort())
				expect(second.keyId).not.toBe(first.keyId)

				// and only once
				expect((await sendAndRead(client, 'AG3')).to).toEqual([])
			} finally {
				await client.end()
			}
		})

		it('keeps the key while nobody leaves', async () => {
			const client = await setup({ devicesByUser })
			try {
				const first = await sendAndRead(client, 'KP1')
				await client.sock.forgetGroupSenderKey(GROUP_A, ALICE_LID)
				expect(await sendAndRead(client, 'KP2')).toEqual({ to: [ALICE_LID], keyId: first.keyId })
				expect(client.rows.get(`sender-key-memory/${GROUP_A}`)).toEqual({
					[ALICE_LID]: true,
					[ALICE_LID_COMPANION]: true,
					[BOB_LID]: true
				})

				// someone who never had the key
				await client.sock.forgetGroupSenderKey(GROUP_A, BOB_LID)
				await client.sock.groupSenderKeys.rotateForParticipants(GROUP_A, [CAROL_LID])
				expect(await sendAndRead(client, 'KP3')).toEqual({ to: [BOB_LID], keyId: first.keyId })
			} finally {
				await client.end()
			}
		})

		it('saves only what changes', async () => {
			let isDown = false
			const client = await setup({ devicesByUser, failWrites: () => isDown })
			const row = `sender-key-memory/${GROUP_A}`
			/** how often the store saved something while the device asked this many times */
			const savesFor = async (jid: string, times = 1) => {
				client.setCalls.length = 0
				for (let i = 0; i < times; i++) await client.sock.forgetGroupSenderKey(GROUP_A, jid)
				return client.setCalls.length
			}

			try {
				await sendAndRead(client, 'SV1')
				expect(await savesFor(ALICE_LID)).toBe(1)
				expect(await savesFor(ALICE_LID, 10)).toBe(0)
				expect(await savesFor(ALICE_PN, 10)).toBe(0)
				expect(await savesFor(ALICE_LID_COMPANION)).toBe(1)

				isDown = true
				await expect(savesFor(BOB_LID)).rejects.toThrow('store is down')
				expect(client.rows.get(row)).toMatchObject({ [BOB_LID]: true })
				isDown = false
				expect(await savesFor(BOB_LID)).toBe(1)
				expect(await savesFor(BOB_LID, 10)).toBe(0)
				expect(client.rows.get(row)).toEqual({ [ALICE_LID]: false, [ALICE_LID_COMPANION]: false, [BOB_LID]: false })

				// everyone gets the key again for a device that can't be matched
				await sendAndRead(client, 'SV2')
				expect(await savesFor(EVE_LID)).toBe(1)
				expect(await savesFor(EVE_LID, 10)).toBe(0)

				// the next message gives it to them, so a later request counts again
				expect((await sendAndRead(client, 'SV3')).to).toHaveLength(3)
				expect(await savesFor(ALICE_LID)).toBe(1)
				client.setCalls.length = 0
				await Promise.all(Array.from({ length: 10 }, () => client.sock.forgetGroupSenderKey(GROUP_A, BOB_LID)))
				expect(client.setCalls).toHaveLength(1)
			} finally {
				isDown = false
				await client.end()
			}
		})

		it('makes a new key when a member leaves after everyone had to get it again', async () => {
			const client = await setup({ devicesByUser })
			try {
				const first = await sendAndRead(client, 'EV1')
				// nobody is listed for this device, and its other address is not known
				await client.sock.forgetGroupSenderKey(GROUP_A, EVE_LID)
				await client.sock.groupSenderKeys.rotateForParticipants(GROUP_A, [BOB_LID])
				client.groups[GROUP_A] = makeGroup(GROUP_A, [{ id: ALICE_LID }])
				const second = await sendAndRead(client, 'EV2')
				expect(second.to).toEqual([ALICE_LID, ALICE_LID_COMPANION].sort())
				expect(second.keyId).not.toBe(first.keyId)
			} finally {
				await client.end()
			}
		})

		it.each([
			['lists its groups', {}],
			['has no list', { withoutList: true }]
		])('makes a new key after a restart when the store %s', async (_, store) => {
			const client = await setup({
				...store,
				initialRows: [[`sender-key-memory/${GROUP_A}`, { [ALICE_LID]: false, [BOB_LID]: true }]]
			})
			try {
				await client.sock.signalRepository.getSenderKeyDistributionMessage({ group: GROUP_A, meId: ME_LID })
				await client.sock.groupSenderKeys.rotateForUser([ALICE_LID], 0)
				expect((await sendAndRead(client, 'RS1')).to).toEqual([ALICE_LID, BOB_LID])
			} finally {
				await client.end()
			}
		})

		it('keeps the key of a community announcement group when the member leaves', async () => {
			const group = { ...makeGroup(GROUP_A, [{ id: ALICE_LID }, { id: BOB_LID }]), isCommunityAnnounce: true }
			const client = await setup({ groups: { [GROUP_A]: group } })
			try {
				await sendAndRead(client, 'CA1')
				await client.sock.forgetGroupSenderKey(GROUP_A, BOB_LID)
				await client.sock.groupSenderKeys.rotateForParticipants(GROUP_A, [BOB_LID])
				expect(client.rows.get(`sender-key-memory/${GROUP_A}`)).toEqual({ [ALICE_LID]: true })
				expect(client.senderKeyIdsForGroup(GROUP_A).length).toBeGreaterThan(0)
			} finally {
				await client.end()
			}
		})

		it('does not add the key to a message sent again', async () => {
			const client = await setup()
			try {
				await sendAndRead(client, 'SA1')
				await client.sock.forgetGroupSenderKey(GROUP_A, ALICE_LID)
				client.skdmsSent.length = 0
				await client.sock.relayMessage(
					GROUP_A,
					{ conversation: 'SA1' },
					{ messageId: 'SA1', participant: { jid: ALICE_LID, count: 1 } }
				)
				const [sent] = client.skdmsSent
				expect(proto.Message.decode(unpadRandomMax16(sent!.bytes)).senderKeyDistributionMessage).toBeFalsy()
			} finally {
				await client.end()
			}
		})
	})

	it('gives a new key again when a message was sent before the session was refreshed', async () => {
		// the handler looks the session up after it replaced the key and before it refreshes the session
		let sendDuring = false
		const client = await setup({
			existingSessions: new Set([ALICE_LID]),
			withKeyBundles: true,
			beforeSessionLookup: async () => {
				if (!sendDuring) return
				sendDuring = false
				// the identity change dropped the device list
				await client.userDevicesCache.set(deviceCacheKey(jidDecode(ALICE_LID)!), [
					{ user: '100000000000001', server: 'lid', device: 0 }
				])
				await client.sock.relayMessage(GROUP_A, { conversation: 'during' }, { messageId: 'SR2' })
			}
		})
		try {
			await client.sock.relayMessage(GROUP_A, { conversation: 'first' }, { messageId: 'SR1' })
			sendDuring = true
			await client.receiveNotification(identityChange('sr-1', ALICE_LID))
			expect(sendDuring).toBe(false)
			client.skdmsSent.length = 0
			await client.sock.relayMessage(GROUP_A, { conversation: 'after' }, { messageId: 'SR3' })
			expect(client.skdmsSent.map(s => s.jid).sort()).toEqual([ALICE_LID, BOB_LID])
		} finally {
			await client.end()
		}
	})

	it('drops the old session after an identity change that happened while offline', async () => {
		const client = await setup()
		const session = `session/${client.sock.signalRepository.jidToSignalProtocolAddress(ALICE_LID)}`
		try {
			client.rows.set(session, new Uint8Array([1]))
			await client.receiveNotification(identityChange('os-1', ALICE_LID, true))
			expect(client.rows.has(session)).toBe(false)
		} finally {
			await client.end()
		}
	})

	it('finishes replacing the key before a send that failed ends', async () => {
		const client = await setup({
			initialRows: [[`sender-key-memory/${GROUP_A}`, { [ALICE_LID]: true, [BOB_LID]: true }]],
			withoutList: true
		})
		try {
			await client.sock.groupSenderKeys.rotateForUser([ALICE_LID])
			const set = client.keys.set
			client.keys.set = async data => {
				await new Promise(resolve => setTimeout(resolve, 20))
				await set(data)
			}

			Object.defineProperty(client.groups, GROUP_A, {
				configurable: true,
				get: () => {
					throw new Error('no metadata')
				}
			})
			await expect(client.sock.sendMessage(GROUP_A, { text: 'fails' })).rejects.toThrow('no metadata')
			expect(client.rows.get(`sender-key-memory/${GROUP_A}`)).toBeUndefined()
		} finally {
			await client.end()
		}
	})
})

describe('group delivery when the stored sender key is missing', () => {
	it.each(['same socket', 'new socket', 'new addressing mode'])('redistributes once on the %s', async scenario => {
		let client = await setup()
		try {
			await client.sock.relayMessage(GROUP_A, { conversation: 'first' }, { messageId: 'A1' })
			const previous = distributedKey(client.skdmsSent[0]!.bytes)
			if (scenario === 'new addressing mode') {
				// The group starts using our other address while the recipient devices stay the same.
				client.groups[GROUP_A]!.addressingMode = WAMessageAddressingMode.PN
			} else {
				const [row] = client.senderKeyIdsForGroup(GROUP_A)
				expect(client.rows.delete(row!)).toBe(true)
				if (scenario === 'new socket') {
					const initialRows = Array.from(client.rows)
					await client.end()
					client = await setup({ initialRows })
				}
			}

			const saved: SignalDataSet[] = []
			const save = client.keys.set
			client.keys.set = async data => {
				saved.push(data)
				await save(data)
			}

			client.skdmsSent.length = 0
			await client.sock.relayMessage(GROUP_A, { conversation: 'next' }, { messageId: 'A2' })
			expect(client.skdmsSent.map(s => s.jid).sort()).toEqual([ALICE_LID, BOB_LID])
			const [alice, bob] = client.skdmsSent.map(s => distributedKey(s.bytes))
			expect(alice).toEqual(bob)
			expect(alice!.signingKey).not.toEqual(previous.signingKey)
			const writes = saved.filter(data => data['sender-key'])
			expect(writes).toHaveLength(1)
			expect(writes[0]?.['sender-key-memory']).toEqual({ [GROUP_A]: null })

			client.skdmsSent.length = 0
			await client.sock.relayMessage(GROUP_A, { conversation: 'later' }, { messageId: 'A3' })
			expect(client.skdmsSent).toHaveLength(0)
		} finally {
			await client.end()
		}
	})
})
