import { jest } from '@jest/globals'
import P from 'pino'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { BinaryNode } from '../../WABinary'

/** In-memory socket client: never connects, hands every outgoing frame to `onSend` */
class FakeSocketClient extends AbstractSocketClient {
	onSend?: (frame: Uint8Array) => void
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
		this.onSend?.(typeof data === 'string' ? Buffer.from(data) : Uint8Array.from(data))
		cb?.()
		return true
	}
}

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { initAuthCreds } = await import('../../Utils/auth-utils')
const { Curve, signedKeyPair } = await import('../../Utils/crypto')
const { encodeBigEndian } = await import('../../Utils/generics')
const { decodeBinaryNode, getBinaryNodeChild, getBinaryNodeChildren, S_WHATSAPP_NET } = await import('../../WABinary')
const { WAMessageAddressingMode } = await import('../../Types')

const ME_PN = '5511999999999@s.whatsapp.net'
const ME_LID = '123456789012345@lid'
const NEW_PN = '5511888888888@s.whatsapp.net'
const NEW_LID = '222222222222222@lid'
const KNOWN_PN = '5511777777777@s.whatsapp.net'
const KNOWN_LID = '444444444444444@lid'
const OTHER_LID = '333333333333333@lid'
const GROUP = '120363000000000001@g.us'

const LIDS: Record<string, string> = { [ME_PN]: ME_LID, [NEW_PN]: NEW_LID, [KNOWN_PN]: KNOWN_LID }

const device = (jid: string, id: number) => jid.replace('@', `:${id}@`)
/** the main device and one companion, as every user in these tests has */
const devicesOf = (jid: string) => [jid, device(jid, 2)]

/** The Noise handshake never runs, so a frame is [intro on the first frame][3-byte length][node] */
const decodeSentFrame = async (frame: Uint8Array): Promise<BinaryNode> => {
	for (const introSize of [0, 4]) {
		const length = (frame[introSize]! << 16) | (frame[introSize + 1]! << 8) | frame[introSize + 2]!
		if (length === frame.length - introSize - 3) {
			return decodeBinaryNode(Buffer.from(frame.subarray(introSize + 3)))
		}
	}

	throw new Error('unrecognised frame')
}

const keyBundle = (jid: string): BinaryNode => {
	const identity = Curve.generateKeyPair()
	const signed = signedKeyPair(identity, 1)
	const preKey = Curve.generateKeyPair()
	return {
		tag: 'user',
		attrs: { jid },
		content: [
			{ tag: 'registration', attrs: {}, content: encodeBigEndian(1234) },
			{ tag: 'type', attrs: {}, content: Buffer.from([5]) },
			{ tag: 'identity', attrs: {}, content: identity.public },
			{
				tag: 'skey',
				attrs: {},
				content: [
					{ tag: 'id', attrs: {}, content: encodeBigEndian(1, 3) },
					{ tag: 'value', attrs: {}, content: signed.keyPair.public },
					{ tag: 'signature', attrs: {}, content: signed.signature }
				]
			},
			{
				tag: 'key',
				attrs: {},
				content: [
					{ tag: 'id', attrs: {}, content: encodeBigEndian(1, 3) },
					{ tag: 'value', attrs: {}, content: preKey.public }
				]
			}
		]
	}
}

/** A socket with the real Signal repository, and a server that answers device lookups and key queries */
const makeHarness = () => {
	const store = new Map<string, unknown>()
	for (const lid of [...Object.values(LIDS), OTHER_LID]) {
		// a token issued this bucket, so a send does not start a privacy token query
		store.set(`tctoken:${lid}`, { token: Buffer.alloc(0), senderTimestamp: Math.floor(Date.now() / 1000) })
	}

	const creds = initAuthCreds()
	creds.me = { id: device(ME_PN, 4), lid: device(ME_LID, 4), name: 'Me' }
	const rosters = new Map<string, unknown>()
	const keyQueries: { jid: string; reason?: string }[][] = []
	const messages = new Map<string, BinaryNode>()
	const refused = new Set<string>()
	const hooks: { afterLookup?: () => Promise<unknown> } = {}
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		logger: P({ level: 'silent' }),
		markOnlineOnConnect: false,
		auth: {
			creds,
			keys: {
				get: async (type: string, ids: string[]) =>
					Object.fromEntries(ids.filter(id => store.has(`${type}:${id}`)).map(id => [id, store.get(`${type}:${id}`)])),
				set: async (data: Record<string, Record<string, unknown>>) => {
					for (const [type, entries] of Object.entries(data)) {
						for (const [id, value] of Object.entries(entries)) {
							if (value === null) store.delete(`${type}:${id}`)
							else store.set(`${type}:${id}`, value)
						}
					}
				}
			} as never
		},
		// the lookup caches the device lists last, after it has saved the mappings
		userDevicesCache: {
			get: <T>(key: string) => rosters.get(key) as T | undefined,
			set: async (key: string, value: unknown) => {
				rosters.set(key, value)
				const { afterLookup } = hooks
				hooks.afterLookup = undefined
				await afterLookup?.()
			},
			del: async (key: string) => void rosters.delete(key),
			flushAll: async () => rosters.clear()
		},
		cachedGroupMetadata: async jid =>
			jid === GROUP
				? {
						id: GROUP,
						subject: 'group',
						owner: undefined,
						addressingMode: WAMessageAddressingMode.LID,
						participants: [{ id: NEW_LID }, { id: KNOWN_LID }, { id: ME_LID }]
					}
				: undefined
	})
	const ws = sock.ws as unknown as FakeSocketClient

	const answer = (node: BinaryNode): BinaryNode[] => {
		const usync = getBinaryNodeChild(node, 'usync')
		if (usync) {
			const users = getBinaryNodeChildren(getBinaryNodeChild(usync, 'list'), 'user')
			const list = users.map(({ attrs }): BinaryNode => {
				const jid = attrs.jid!
				const devices = [0, 2].map(id => ({ tag: 'device', attrs: { id: String(id), 'key-index': '1' } }))
				return {
					tag: 'user',
					attrs: { jid },
					content: [
						{ tag: 'devices', attrs: {}, content: [{ tag: 'device-list', attrs: {}, content: devices }] },
						{ tag: 'lid', attrs: { val: LIDS[jid] ?? jid } }
					]
				}
			})
			return [{ tag: 'usync', attrs: {}, content: [{ tag: 'list', attrs: {}, content: list }] }]
		}

		const users = getBinaryNodeChildren(getBinaryNodeChild(node, 'key'), 'user')
		if (node.attrs.xmlns !== 'encrypt' || !users.length) return []
		keyQueries.push(users.map(({ attrs }) => ({ jid: attrs.jid!, reason: attrs.reason })))
		const list = users.map(
			({ attrs }): BinaryNode =>
				refused.has(attrs.jid!)
					? {
							tag: 'user',
							attrs: { jid: attrs.jid! },
							content: [{ tag: 'error', attrs: { code: '406', text: 'not-acceptable' } }]
						}
					: keyBundle(attrs.jid!)
		)
		return [{ tag: 'list', attrs: {}, content: list }]
	}

	ws.onSend = frame => {
		void decodeSentFrame(frame).then(node => {
			const { id } = node.attrs
			if (node.tag === 'message') messages.set(id!, node)
			if (node.tag !== 'iq' || !id) return
			const reply = { tag: 'iq', attrs: { id, type: 'result', from: S_WHATSAPP_NET }, content: answer(node) }
			setImmediate(() => sock.ws.emit(`TAG:${id}`, reply))
		})
	}

	let sends = 0
	/** sends a message and returns the devices it was encrypted for */
	const send = async (jid: string) => {
		const messageId = `MSG_${++sends}`
		await sock.relayMessage(jid, { conversation: 'hello' }, { messageId })
		// the frame is decoded asynchronously
		while (!messages.has(messageId)) await new Promise(resolve => setImmediate(resolve))
		const participants = getBinaryNodeChild(messages.get(messageId), 'participants')
		return getBinaryNodeChildren(participants, 'to')
			.map(({ attrs }) => attrs.jid!)
			.sort()
	}

	return { sock, keyQueries, refused, hooks, send }
}

const withoutReason = (jids: string[]) => jids.map(jid => ({ jid, reason: undefined }))
const sorted = (query: { jid: string; reason?: string }[] = []) =>
	[...query].sort((a, b) => (a.jid < b.jid ? -1 : a.jid > b.jid ? 1 : 0))

// a socket is built per test; give it room on a loaded machine
jest.setTimeout(60_000)

describe('key query of the first message to a contact', () => {
	it.each([
		['phone number', NEW_PN, ME_PN],
		['LID', NEW_LID, ME_LID]
	])('asks once for the main and companion devices of a %s', async (_, contact, me) => {
		const { sock, keyQueries, send } = makeHarness()
		try {
			const reached = [...devicesOf(contact), ...devicesOf(me)].sort()
			expect(await send(contact)).toEqual(reached)
			expect(keyQueries.map(sorted)).toEqual([withoutReason([...devicesOf(NEW_LID), ...devicesOf(ME_LID)].sort())])

			expect(await send(contact)).toEqual(reached)
			expect(keyQueries).toHaveLength(1)
		} finally {
			await sock.end(undefined)
		}
	})

	it('asks once for the new members of a group, and not for the known ones', async () => {
		const { sock, keyQueries, send } = makeHarness()
		try {
			await send(KNOWN_LID)
			keyQueries.length = 0

			const reached = [...devicesOf(NEW_LID), ...devicesOf(KNOWN_LID), ...devicesOf(ME_LID)].sort()
			expect(await send(GROUP)).toEqual(reached)
			expect(keyQueries.map(sorted)).toEqual([withoutReason(devicesOf(NEW_LID).sort())])
		} finally {
			await sock.end(undefined)
		}
	})

	it.each([
		['companion', device(NEW_LID, 2), NEW_PN],
		['main device', NEW_LID, device(NEW_PN, 2)]
	])('still reaches the other devices when the keys of the %s are refused', async (_, refusedJid, reachedJid) => {
		const { sock, keyQueries, refused, send } = makeHarness()
		try {
			refused.add(refusedJid)
			expect(await send(NEW_PN)).toEqual([reachedJid, ...devicesOf(ME_PN)].sort())
			expect(keyQueries).toHaveLength(1)
		} finally {
			await sock.end(undefined)
		}
	})

	it('asks for the new LID when the mapping changes after the device lookup', async () => {
		const { sock, keyQueries, hooks, send } = makeHarness()
		try {
			hooks.afterLookup = () => sock.signalRepository.lidMapping.storeLIDPNMappings([{ lid: OTHER_LID, pn: NEW_PN }])
			expect(await send(NEW_PN)).toEqual([...devicesOf(NEW_PN), ...devicesOf(ME_PN)].sort())
			expect(keyQueries.map(sorted)).toEqual([withoutReason([...devicesOf(OTHER_LID), ...devicesOf(ME_LID)].sort())])
		} finally {
			await sock.end(undefined)
		}
	})

	it('still replaces the session of a newly mapped LID that already has one', async () => {
		const { sock, keyQueries, send } = makeHarness()
		try {
			await sock.assertSessions([NEW_LID])
			keyQueries.length = 0

			expect(await send(NEW_PN)).toEqual([...devicesOf(NEW_PN), ...devicesOf(ME_PN)].sort())
			expect(keyQueries.map(sorted)).toEqual([
				[{ jid: NEW_LID, reason: 'identity' }],
				withoutReason([device(NEW_LID, 2), ...devicesOf(ME_LID)].sort())
			])
		} finally {
			await sock.end(undefined)
		}
	})
})
