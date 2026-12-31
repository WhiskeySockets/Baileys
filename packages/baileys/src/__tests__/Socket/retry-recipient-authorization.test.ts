import { jest } from '@jest/globals'
import P from 'pino'
import type { proto } from 'protococktail'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { GroupMetadata, SignalKeyStore } from '../../Types'
import type { BinaryNode } from '../../WABinary'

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

const { DEFAULT_CONNECTION_CONFIG, KEY_BUNDLE_TYPE } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { initAuthCreds } = await import('../../Utils/auth-utils')
const { encodeBigEndian } = await import('../../Utils/generics')
const { decodeBinaryNode, S_WHATSAPP_NET } = await import('../../WABinary')

const ME_PN = '5511999999999:4@s.whatsapp.net'
const ME_LID = '123456789012345:4@lid'
const ME_LID_OTHER = '123456789012345:7@lid'
const GROUP = '120363000000000000@g.us'
const ALICE_LID = '222222222222222@lid'
const ALICE_LID_COMPANION = '222222222222222:5@lid'
const ALICE_PN = '5522222222222@s.whatsapp.net'
const ALICE_PN_COMPANION = '5522222222222:5@s.whatsapp.net'
const ALICE_LID_HOSTED = '222222222222222:99@hosted.lid'
const ALICE_PN_HOSTED = '5522222222222:99@hosted'
const BOB_LID = '333333333333333@lid'
const EVE_LID = '999999999999999@lid'
const SAME_DIGITS_AS_ALICE_PN_LID = '5522222222222@lid'
const SENT_AT = '1700000000'

const decodeSentFrame = async (frame: Uint8Array): Promise<BinaryNode> => {
	for (const introSize of [0, 4]) {
		const length = (frame[introSize]! << 16) | (frame[introSize + 1]! << 8) | frame[introSize + 2]!
		if (length === frame.length - introSize - 3) {
			return decodeBinaryNode(Buffer.from(frame.subarray(introSize + 3)))
		}
	}

	throw new Error('unrecognised frame')
}

const keyBundle = (): BinaryNode[] => [
	{ tag: 'registration', attrs: {}, content: encodeBigEndian(4321) },
	{
		tag: 'keys',
		attrs: {},
		content: [
			{ tag: 'type', attrs: {}, content: KEY_BUNDLE_TYPE },
			{ tag: 'identity', attrs: {}, content: new Uint8Array(32).fill(1) },
			{
				tag: 'key',
				attrs: {},
				content: [
					{ tag: 'id', attrs: {}, content: encodeBigEndian(7, 3) },
					{ tag: 'value', attrs: {}, content: new Uint8Array(32).fill(2) }
				]
			},
			{
				tag: 'skey',
				attrs: {},
				content: [
					{ tag: 'id', attrs: {}, content: encodeBigEndian(1, 3) },
					{ tag: 'value', attrs: {}, content: new Uint8Array(32).fill(3) },
					{ tag: 'signature', attrs: {}, content: new Uint8Array(64).fill(4) }
				]
			}
		]
	}
]

const retryReceipt = (from: string, participant: string, id: string, withKeys = false): BinaryNode => ({
	tag: 'receipt',
	attrs: { from, participant, id, type: 'retry', t: SENT_AT },
	content: [{ tag: 'retry', attrs: { count: '1', id, t: SENT_AT, v: '1' } }, ...(withKeys ? keyBundle() : [])]
})

const groupRoster: GroupMetadata = {
	id: GROUP,
	owner: '123456789012345@lid',
	subject: 'Test Group',
	addressingMode: 'lid' as GroupMetadata['addressingMode'],
	participants: [
		{ id: '123456789012345@lid', admin: 'admin' },
		{ id: ALICE_LID, phoneNumber: ALICE_PN, admin: null }
	]
}

const setup = async ({
	storedMessages = new Map<string, proto.IMessage>(),
	cachedGroupMetadata,
	initialSenderKeyMemory,
	serverMembers
}: {
	storedMessages?: Map<string, proto.IMessage>
	cachedGroupMetadata?: (jid: string) => Promise<GroupMetadata | undefined>
	initialSenderKeyMemory?: Record<string, boolean>
	/** the group members the server answers with. Without it, group lookups fail */
	serverMembers?: string[]
} = {}) => {
	const creds = initAuthCreds()
	creds.me = { id: ME_PN, lid: ME_LID, name: 'Me' }

	const rows = new Map<string, unknown>([
		['lid-mapping/5522222222222', '222222222222222'],
		['lid-mapping/222222222222222_reverse', '5522222222222']
	])
	if (initialSenderKeyMemory) {
		rows.set(`sender-key-memory/${GROUP}`, { ...initialSenderKeyMemory })
	}

	const keys: SignalKeyStore = {
		get: async (type, ids) =>
			Object.fromEntries(
				ids.filter(id => rows.has(`${type}/${id}`)).map(id => [id, rows.get(`${type}/${id}`)])
			) as never,
		set: async data => {
			for (const [type, entries] of Object.entries(data)) {
				for (const [id, value] of Object.entries(entries)) {
					if (value === null || value === undefined) rows.delete(`${type}/${id}`)
					else rows.set(`${type}/${id}`, value)
				}
			}
		}
	}

	const injectE2ESession = jest.fn(async () => {})
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		logger: P({ level: 'silent' }),
		markOnlineOnConnect: false,
		maxMsgRetryCount: 5,
		enableRecentMessageCache: true,
		cachedGroupMetadata,
		getMessage: async key => storedMessages.get(key.id!),
		auth: { creds, keys },
		makeSignalRepository: (auth, logger, pnFromLIDUSync) => ({
			...DEFAULT_CONNECTION_CONFIG.makeSignalRepository(auth, logger, pnFromLIDUSync),
			validateSession: async () => ({ exists: true }),
			getSessionInfo: async () => null,
			hasSenderKey: async () => true,
			getSenderKeyDistributionMessage: async () => new Uint8Array([9, 9]),
			injectE2ESession,
			encryptMessage: async () => ({ type: 'msg' as const, ciphertext: new Uint8Array([1, 2, 3]) }),
			encryptGroupMessage: async () => ({
				ciphertext: new Uint8Array([4, 5, 6]),
				senderKeyDistributionMessage: new Uint8Array([9, 9])
			})
		})
	})

	await sock.userDevicesCache.set('123456789012345@lid', [
		{ user: '123456789012345', server: 'lid', device: 0 },
		{ user: '123456789012345', server: 'lid', device: 4 },
		{ user: '123456789012345', server: 'lid', device: 7 }
	])
	await sock.userDevicesCache.set('222222222222222@lid', [
		{ user: '222222222222222', server: 'lid', device: 0 },
		{ user: '222222222222222', server: 'lid', device: 5 }
	])
	await sock.userDevicesCache.set('333333333333333@lid', [{ user: '333333333333333', server: 'lid', device: 0 }])

	const ws = sock.ws as unknown as FakeSocketClient
	const answered = new Set<string>()
	let decodedCursor = 0
	let groupLookups = 0
	const sentNodes: BinaryNode[] = []
	const pump = async () => {
		while (decodedCursor < ws.sent.length) {
			sentNodes.push(await decodeSentFrame(ws.sent[decodedCursor++]!))
		}

		for (const node of sentNodes) {
			const id = node.attrs.id
			if (node.tag !== 'iq' || !id || answered.has(id)) continue
			answered.add(id)
			if (node.attrs.xmlns === 'w:g2') {
				groupLookups++
				sock.ws.emit(`TAG:${id}`, {
					tag: 'iq',
					attrs: { id, type: serverMembers ? 'result' : 'error', from: GROUP },
					content: serverMembers
						? [
								{
									tag: 'group',
									attrs: { id: GROUP.split('@')[0]!, subject: 'Test Group', addressing_mode: 'lid' },
									content: serverMembers.map(jid => ({ tag: 'participant', attrs: { jid } }))
								}
							]
						: [{ tag: 'error', attrs: { code: '500', text: 'internal-server-error' } }]
				})
				continue
			}

			sock.ws.emit(`TAG:${id}`, {
				tag: 'iq',
				attrs: { id, type: 'result', from: S_WHATSAPP_NET },
				content: [{ tag: 'list', attrs: {} }]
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

	const [handleReceipt] = sock.ws.listeners('CB:receipt') as ((node: BinaryNode) => Promise<void>)[]

	return {
		sock,
		rows,
		injectE2ESession,
		groupLookups: () => groupLookups,
		receive: async (node: BinaryNode) => {
			await handleReceipt!(node)
			await pump()
		},
		clearSent: async () => {
			await pump()
			sentNodes.length = 0
		},
		resent: async () => {
			await pump()
			return sentNodes.filter(node => node.tag === 'message')
		},
		acks: async () => {
			await pump()
			return sentNodes.filter(node => node.tag === 'ack')
		},
		end: async () => {
			stopped = true
			await responder
			await new Promise(resolve => setTimeout(resolve, 50))
			await sock.end(undefined)
		}
	}
}

describe('retry recipient authorization', () => {
	// hosted devices are left out when the sender key goes to a group or a status audience (WAWebBroadcastKeyDistribution)
	describe.each([ALICE_LID_HOSTED, ALICE_PN_HOSTED])("a contact's hosted device %s", hosted => {
		it.each([
			['a group message', GROUP],
			['a status', 'status@broadcast']
		])('gets no copy of %s, and the other devices still do', async (_, chat) => {
			const client = await setup({ cachedGroupMetadata: async () => groupRoster })
			try {
				const id = await client.sock.relayMessage(
					chat,
					{ conversation: 'hello' },
					{ messageId: 'HOSTED_1', statusJidList: [ALICE_LID] }
				)
				await client.clearSent()

				await client.receive(retryReceipt(chat, hosted, id, true))
				expect(await client.resent()).toHaveLength(0)
				expect(client.injectE2ESession).not.toHaveBeenCalled()

				await client.receive(retryReceipt(chat, ALICE_LID_COMPANION, id))
				expect((await client.resent()).map(m => m.attrs.participant)).toEqual([ALICE_LID_COMPANION])
			} finally {
				await client.end()
			}
		})

		it('gets no copy of a group message that comes from getMessage', async () => {
			const client = await setup({
				storedMessages: new Map([['HOSTED_2', { conversation: 'hello' }]]),
				cachedGroupMetadata: async () => groupRoster
			})
			try {
				await client.receive(retryReceipt(GROUP, hosted, 'HOSTED_2', true))
				expect(await client.resent()).toHaveLength(0)
				expect(client.injectE2ESession).not.toHaveBeenCalled()
			} finally {
				await client.end()
			}
		})
	})

	describe('group messages and group reactions', () => {
		it('refuses a group retry from a non-member without injecting keys or clearing sender-key-memory, and allows members and own devices', async () => {
			const client = await setup({
				cachedGroupMetadata: async jid => (jid === GROUP ? groupRoster : undefined)
			})
			try {
				const msgId = await client.sock.relayMessage(
					GROUP,
					{ conversation: 'secret group msg' },
					{ messageId: 'GRP_1' }
				)
				await client.clearSent()
				const memoryBefore = { ...(client.rows.get(`sender-key-memory/${GROUP}`) as Record<string, boolean>) }

				await client.receive(retryReceipt(GROUP, EVE_LID, msgId, true))
				expect(await client.resent()).toHaveLength(0)
				expect(client.injectE2ESession).not.toHaveBeenCalled()
				expect(client.rows.get(`sender-key-memory/${GROUP}`)).toEqual(memoryBefore)
				expect((await client.acks()).some(ack => ack.attrs.id === msgId)).toBe(true)

				// A LID sharing digits with Alice's PN is not Alice
				await client.receive(retryReceipt(GROUP, SAME_DIGITS_AS_ALICE_PN_LID, msgId))
				expect(await client.resent()).toHaveLength(0)

				// Member companion device (LID) is allowed
				await client.receive(retryReceipt(GROUP, ALICE_LID_COMPANION, msgId))
				// Member companion device in PN addressing is also allowed via mapping
				await client.receive(retryReceipt(GROUP, ALICE_PN_COMPANION, msgId))
				// Own other device is allowed
				await client.receive(retryReceipt(GROUP, ME_LID_OTHER, msgId))

				const resent = await client.resent()
				expect(resent.map(m => m.attrs.participant)).toEqual([ALICE_LID_COMPANION, ALICE_PN_COMPANION, ME_LID_OTHER])
			} finally {
				await client.end()
			}
		})

		it('does not reuse lastRecipients when a group swaps one member for another of the same set size', async () => {
			let currentRoster: GroupMetadata = {
				id: GROUP,
				owner: undefined,
				subject: 'Swap Group',
				participants: [{ id: ALICE_LID }, { id: '123456789012345@lid' }]
			}
			const client = await setup({
				cachedGroupMetadata: async jid => (jid === GROUP ? currentRoster : undefined)
			})
			try {
				await client.sock.userDevicesCache.set(EVE_LID, [{ user: '999999999999999', server: 'lid', device: 0 }])
				await client.sock.relayMessage(GROUP, { conversation: 'first' }, { messageId: 'GRP_SWAP_1' })
				currentRoster = {
					id: GROUP,
					owner: undefined,
					subject: 'Swap Group',
					participants: [{ id: EVE_LID }, { id: '123456789012345@lid' }]
				}
				const msgId2 = await client.sock.relayMessage(GROUP, { conversation: 'second' }, { messageId: 'GRP_SWAP_2' })
				await client.clearSent()

				await client.receive(retryReceipt(GROUP, ALICE_LID, msgId2))
				expect(await client.resent()).toHaveLength(0)

				await client.receive(retryReceipt(GROUP, EVE_LID, msgId2))
				const resent = await client.resent()
				expect(resent.map(m => m.attrs.participant)).toEqual([EVE_LID])
			} finally {
				await client.end()
			}
		})

		it('refuses a group reaction retry from a non-member', async () => {
			const client = await setup({
				cachedGroupMetadata: async jid => (jid === GROUP ? groupRoster : undefined)
			})
			try {
				const msgId = await client.sock.relayMessage(
					GROUP,
					{
						reactionMessage: {
							key: { remoteJid: GROUP, fromMe: false, id: 'ORIG_1', participant: ALICE_LID },
							text: '👍'
						}
					},
					{ messageId: 'GRP_REACT_1' }
				)
				await client.clearSent()

				await client.receive(retryReceipt(GROUP, EVE_LID, msgId, true))
				expect(await client.resent()).toHaveLength(0)
				expect(client.injectE2ESession).not.toHaveBeenCalled()

				await client.receive(retryReceipt(GROUP, ALICE_LID, msgId))
				expect(await client.resent()).toHaveLength(1)
			} finally {
				await client.end()
			}
		})

		it('falls back to cachedGroupMetadata after reconnect when the message comes from getMessage', async () => {
			const stored = new Map<string, proto.IMessage>([['GRP_OLD', { conversation: 'before reconnect' }]])
			const client = await setup({
				storedMessages: stored,
				cachedGroupMetadata: async jid => (jid === GROUP ? groupRoster : undefined),
				initialSenderKeyMemory: { [ALICE_LID]: true }
			})
			try {
				await client.receive(retryReceipt(GROUP, EVE_LID, 'GRP_OLD', true))
				expect(await client.resent()).toHaveLength(0)
				expect(client.injectE2ESession).not.toHaveBeenCalled()
				expect(client.rows.get(`sender-key-memory/${GROUP}`)).toEqual({ [ALICE_LID]: true })

				await client.receive(retryReceipt(GROUP, ALICE_PN, 'GRP_OLD'))
				expect(await client.resent()).toHaveLength(1)
			} finally {
				await client.end()
			}
		})
	})

	describe('group member lists that are out of date', () => {
		const stored = () => new Map<string, proto.IMessage>([['GRP_OLD', { conversation: 'before reconnect' }]])

		it('answers a member the app list misses, after asking the server', async () => {
			const client = await setup({
				cachedGroupMetadata: async () => groupRoster,
				serverMembers: [ALICE_LID, BOB_LID]
			})
			try {
				const msgId = await client.sock.relayMessage(GROUP, { conversation: 'hi' }, { messageId: 'GRP_STALE' })
				await client.clearSent()

				await client.receive(retryReceipt(GROUP, BOB_LID, msgId))
				expect((await client.resent()).map(m => m.attrs.participant)).toEqual([BOB_LID])

				await client.receive(retryReceipt(GROUP, EVE_LID, msgId, true))
				expect(await client.resent()).toHaveLength(1)
				expect(client.injectE2ESession).not.toHaveBeenCalled()
			} finally {
				await client.end()
			}
		})

		it('asks the server after a restart when the app keeps no list', async () => {
			const client = await setup({ storedMessages: stored(), serverMembers: [ALICE_LID] })
			try {
				await client.receive(retryReceipt(GROUP, EVE_LID, 'GRP_OLD', true))
				expect(await client.resent()).toHaveLength(0)
				expect(client.injectE2ESession).not.toHaveBeenCalled()

				await client.receive(retryReceipt(GROUP, ALICE_LID, 'GRP_OLD'))
				expect(await client.resent()).toHaveLength(1)
				expect(client.groupLookups()).toBeGreaterThan(0)
			} finally {
				await client.end()
			}
		})

		it('refuses when the lookup fails', async () => {
			const client = await setup({ storedMessages: stored() })
			try {
				await client.receive(retryReceipt(GROUP, ALICE_LID, 'GRP_OLD', true))
				expect(client.groupLookups()).toBeGreaterThan(0)
				expect(await client.resent()).toHaveLength(0)
				expect(client.injectE2ESession).not.toHaveBeenCalled()
			} finally {
				await client.end()
			}
		})
	})

	describe('status broadcasts', () => {
		it('refuses a status retry from someone outside statusJidList without evicting the cached status, and allows audience members and own devices', async () => {
			const client = await setup()
			try {
				const msgId = await client.sock.relayMessage(
					'status@broadcast',
					{ conversation: 'private status' },
					{ messageId: 'STATUS_1', statusJidList: [ALICE_LID] }
				)
				await client.clearSent()

				await client.receive(retryReceipt('status@broadcast', BOB_LID, msgId, true))
				expect(await client.resent()).toHaveLength(0)
				expect(client.injectE2ESession).not.toHaveBeenCalled()

				// Audience member (via PN mapping) and own other device are allowed
				await client.receive(retryReceipt('status@broadcast', ALICE_PN_COMPANION, msgId))
				const resentToAlice = await client.resent()
				expect(resentToAlice).toHaveLength(1)
				expect(resentToAlice[0]!.attrs.participant).toBe(ALICE_PN_COMPANION)
			} finally {
				await client.end()
			}
		})

		it('allows own other device to retry a status broadcast', async () => {
			const client = await setup()
			try {
				const msgId = await client.sock.relayMessage(
					'status@broadcast',
					{ conversation: 'private status' },
					{ messageId: 'STATUS_2', statusJidList: [ALICE_LID] }
				)
				await client.clearSent()

				await client.receive(retryReceipt('status@broadcast', ME_LID_OTHER, msgId))
				const resent = await client.resent()
				expect(resent).toHaveLength(1)
				expect(resent[0]!.attrs.participant).toBe(ME_LID_OTHER)
			} finally {
				await client.end()
			}
		})
	})

	describe('status reactions', () => {
		it('refuses a status reaction retry from a third party even when loaded from getMessage after reconnect', async () => {
			const stored = new Map<string, proto.IMessage>([
				[
					'SREACT_1',
					{
						reactionMessage: {
							key: { remoteJid: 'status@broadcast', fromMe: false, id: 'ALICE_STATUS', participant: ALICE_LID },
							text: '💚'
						}
					}
				]
			])
			const client = await setup({ storedMessages: stored })
			try {
				await client.receive(retryReceipt('status@broadcast', BOB_LID, 'SREACT_1', true))
				expect(await client.resent()).toHaveLength(0)
				expect(client.injectE2ESession).not.toHaveBeenCalled()

				await client.receive(retryReceipt('status@broadcast', ALICE_PN_COMPANION, 'SREACT_1'))
				await client.receive(retryReceipt('status@broadcast', ME_LID_OTHER, 'SREACT_1'))
				const resent = await client.resent()
				expect(resent.map(m => m.attrs.participant)).toEqual([ALICE_PN_COMPANION, ME_LID_OTHER])
			} finally {
				await client.end()
			}
		})

		it('allows only own devices to retry a reaction to our own status', async () => {
			const stored = new Map<string, proto.IMessage>([
				[
					'SREACT_OWN',
					{
						reactionMessage: {
							key: { remoteJid: 'status@broadcast', fromMe: true, id: 'MY_STATUS' },
							text: '💚'
						}
					}
				]
			])
			const client = await setup({ storedMessages: stored })
			try {
				await client.receive(retryReceipt('status@broadcast', ALICE_LID, 'SREACT_OWN', true))
				expect(await client.resent()).toHaveLength(0)

				await client.receive(retryReceipt('status@broadcast', ME_LID_OTHER, 'SREACT_OWN'))
				expect(await client.resent()).toHaveLength(1)
			} finally {
				await client.end()
			}
		})
	})
})
