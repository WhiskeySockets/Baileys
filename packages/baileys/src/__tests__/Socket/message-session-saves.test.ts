import { jest } from '@jest/globals'
import P from 'pino'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { GroupMetadata, SignalDataSet, SignalDataTypeMap, SignalKeyStore } from '../../Types'
import type { BinaryNode, FullJid } from '../../WABinary'

/** Never connects, and hands every outgoing frame to `onSend` */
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

const { default: makeWASocket } = await import('../../Socket')
const { makeLibSignalRepository } = await import('../../Signal/libsignal')
const { addTransactionCapability, initAuthCreds } = await import('../../Utils/auth-utils')
const { generateSignalPubKey } = await import('../../Utils/crypto')
const { canJoinSaves } = await import('../../Utils/joined-saves')
const { decodeBinaryNode, getBinaryNodeChild, getBinaryNodeChildren, jidDecode } = await import('../../WABinary')

const logger = P({ level: 'silent' })
const ME = '100000000000001'
const FRIEND = '200000000000002'
const GROUP = '120363000000000001@g.us'
const DEVICES: Record<string, number[]> = { [ME]: [0, 1, 2], [FRIEND]: [0, 1, 2, 3] }
/** every device a message to the friend goes to: not the one that sends */
const RECIPIENTS = [
	`${ME}@lid`,
	`${ME}:2@lid`,
	`${FRIEND}@lid`,
	`${FRIEND}:1@lid`,
	`${FRIEND}:2@lid`,
	`${FRIEND}:3@lid`
]

const makeMemoryStore = (log: (entry: string[]) => void = () => {}, refuse: (id: string) => boolean = () => false) => {
	const rows = new Map<string, unknown>()
	const store: SignalKeyStore = {
		get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
			const found: { [id: string]: SignalDataTypeMap[T] } = {}
			for (const id of ids) {
				const value = rows.get(`${type}/${id}`)
				if (value !== undefined) found[id] = value as SignalDataTypeMap[T]
			}

			return found
		},
		set: async (data: SignalDataSet) => {
			const entries = Object.entries(data).flatMap(([type, records]) =>
				Object.entries(records).map(([id, value]) => [type, id, value] as const)
			)
			const sessions = entries.filter(([type]) => type === 'session').map(([, id]) => id)
			if (sessions.some(refuse)) throw new Error('not saved')
			if (sessions.length) log(sessions.sort())
			for (const [type, id, value] of entries) {
				if (value === null) rows.delete(`${type}/${id}`)
				else rows.set(`${type}/${id}`, value)
			}
		}
	}
	return store
}

const decodeSentFrame = async (frame: Uint8Array): Promise<BinaryNode | undefined> => {
	for (const introSize of [0, 4]) {
		const length = (frame[introSize]! << 16) | (frame[introSize + 1]! << 8) | frame[introSize + 2]!
		if (length === frame.length - introSize - 3) return decodeBinaryNode(Buffer.from(frame.subarray(introSize + 3)))
	}
}

const makeHarness = async ({ mark = true, refuse = (id: string) => !id } = {}) => {
	/** the sessions of each save, and `sent` for a message that goes out, in their order */
	const log: (string[] | 'sent')[] = []
	const messages: BinaryNode[] = []
	let refuses = (id: string) => !id
	const store = makeMemoryStore(
		sessions => log.push(sessions),
		id => refuses(id)
	)
	const creds = initAuthCreds()
	creds.me = { id: '15550000001:1@s.whatsapp.net', lid: `${ME}:1@lid`, name: 'Me' }
	const participants = [ME, FRIEND].map(user => ({ id: `${user}@lid`, admin: null }))
	const sock = makeWASocket({
		logger,
		markOnlineOnConnect: false,
		auth: { creds, keys: mark ? canJoinSaves(store) : store },
		transactionOpts: { maxCommitRetries: 2, delayBetweenTriesMs: 1 },
		cachedGroupMetadata: async () =>
			({ id: GROUP, subject: 'g', owner: undefined, addressingMode: 'lid', participants }) as GroupMetadata,
		userDevicesCache: {
			get: async <T>(jid: string) => {
				const { user } = jidDecode(jid)!
				return DEVICES[user]!.map((device): FullJid => ({ user, server: 'lid', device })) as T
			},
			set: async () => {},
			del: async () => {},
			flushAll: async () => {}
		}
	})
	const peers = new Map<string, ReturnType<typeof makeLibSignalRepository>>()
	for (const jid of RECIPIENTS) {
		const peer = initAuthCreds()
		const keys = addTransactionCapability(makeMemoryStore(), logger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
		peers.set(jid, makeLibSignalRepository({ creds: peer, keys }, logger))
		await sock.signalRepository.injectE2ESession({
			jid,
			session: {
				registrationId: peer.registrationId,
				identityKey: generateSignalPubKey(peer.signedIdentityKey.public),
				signedPreKey: {
					keyId: peer.signedPreKey.keyId,
					publicKey: generateSignalPubKey(peer.signedPreKey.keyPair.public),
					signature: peer.signedPreKey.signature
				}
			}
		})
	}

	const allSessions = log.splice(0).flat().sort()
	refuses = refuse
	const ws = sock.ws as unknown as FakeSocketClient
	ws.onSend = async frame => {
		const node = (await decodeSentFrame(frame))!
		const { id } = node.attrs
		if (node.tag === 'message') {
			log.push('sent')
			messages.push(node)
		} else if (node.tag === 'iq') {
			ws.emit(`TAG:${id}`, { tag: 'iq', attrs: { id, type: 'result', from: 's.whatsapp.net' }, content: [] })
		}
	}

	/** What each device got, decrypted */
	const received = async () => {
		const texts: Record<string, string[]> = {}
		for (const node of messages) {
			for (const to of getBinaryNodeChildren(getBinaryNodeChild(node, 'participants'), 'to')) {
				const { attrs, content } = getBinaryNodeChild(to, 'enc')!
				const ciphertext = content as Uint8Array
				const type = attrs.type as 'pkmsg' | 'msg'
				await peers.get(to.attrs.jid!)!.decryptMessage({ jid: `${ME}:1@lid`, type, ciphertext })
				;(texts[to.attrs.jid!] ??= []).push(node.attrs.id!)
			}
		}

		return texts
	}

	return { sock, log, allSessions, received, end: () => sock.end(undefined) }
}

describe('the sessions of a sent message', () => {
	it('are saved together for all devices, before it goes out', async () => {
		const { sock, log, allSessions, received, end } = await makeHarness()
		expect(allSessions).toHaveLength(RECIPIENTS.length)
		await sock.sendMessage(`${FRIEND}@lid`, { text: 'hi' }, { messageId: 'A' })
		expect(log.pop()).toBe('sent')
		expect(log.flat().sort()).toEqual(allSessions)
		// one save, or a few on a busy machine, where the send pauses to let other work run
		expect(log.length).toBeLessThan(RECIPIENTS.length)
		expect(await received()).toEqual(Object.fromEntries(RECIPIENTS.map(jid => [jid, ['A']])))
		await end()
	})

	it('are saved one by one in a store of the app', async () => {
		const { sock, log, allSessions, end } = await makeHarness({ mark: false })
		await sock.sendMessage(`${FRIEND}@lid`, { text: 'hi' })
		expect(log.pop()).toBe('sent')
		expect(log.every(sessions => sessions.length === 1)).toBe(true)
		expect(log.flat().sort()).toEqual(allSessions)
		await end()
	})

	it('leave out only the device whose session could not be saved', async () => {
		const { sock, log, allSessions, received, end } = await makeHarness({
			refuse: id => id.startsWith(FRIEND) && id.endsWith('.2')
		})
		await sock.sendMessage(`${FRIEND}@lid`, { text: 'hi' }, { messageId: 'A' })
		expect(log.pop()).toBe('sent')
		expect(log.flat().sort()).toEqual(allSessions.filter(id => !(id.startsWith(FRIEND) && id.endsWith('.2'))))
		expect(Object.keys(await received()).sort()).toEqual(RECIPIENTS.filter(jid => jid !== `${FRIEND}:2@lid`).sort())
		await end()
	})

	it('send nothing when none could be saved', async () => {
		const { sock, log, end } = await makeHarness({ refuse: () => true })
		await expect(sock.sendMessage(`${FRIEND}@lid`, { text: 'hi' })).rejects.toThrow('All encryptions failed')
		expect(log).toEqual([])
		await end()
	})

	it('are never used twice for messages to the same devices from two chats at once', async () => {
		const { sock, received, end } = await makeHarness()
		const chats = [`${FRIEND}@lid`, GROUP, `${FRIEND}@lid`, `${FRIEND}@lid`]
		await Promise.all(chats.map((jid, i) => sock.sendMessage(jid, { text: 'hi' }, { messageId: `M${i}` })))
		const texts = await received()
		// a used key or a lost step would have failed to decrypt
		for (const jid of RECIPIENTS) expect(texts[jid]?.sort()).toEqual(['M0', 'M1', 'M2', 'M3'])
		await end()
	})
})
