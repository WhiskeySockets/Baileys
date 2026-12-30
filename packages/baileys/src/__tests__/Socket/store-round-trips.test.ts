import NodeCache from '@cacheable/node-cache'
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals'
import { AbstractSocketClient } from '../../Socket/Client/types'
import { deviceCacheKey } from '../../Socket/device-cache'
import type { CacheStore, GroupMetadata } from '../../Types'
import { WAMessageAddressingMode } from '../../Types'
import { delay } from '../../Utils/generics'
import type { AuthStore } from '../../Utils/open-auth-store'
import {
	type BinaryNode,
	decodeBinaryNode,
	type FullJid,
	getBinaryNodeChild,
	getBinaryNodeChildren,
	jidDecode,
	S_WHATSAPP_NET
} from '../../WABinary'
import { DATABASES, silent, type TestDatabase } from '../TestUtils/auth-database'

class FakeSocketClient extends AbstractSocketClient {
	onSend?: (data: Uint8Array) => void
	isOpen = true
	isClosed = false
	isClosing = false
	isConnecting = false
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
const { default: makeSocket } = await import('../../Socket')
const { makeCacheableSignalKeyStore } = await import('../../Utils/auth-utils')
const { Curve, signedKeyPair } = await import('../../Utils/crypto')
const { pair } = await import('../TestUtils/signal-side')

const GROUP = '120363000000000001@g.us'
const [ME_PN, ME_LID] = ['444:5@s.whatsapp.net', '9444:5@lid']
const member = (i: number) => `${70_000 + i}@lid`

const decodeFrame = async (frame: Uint8Array): Promise<BinaryNode> => {
	// the first frame has an introduction
	for (const start of [0, 4]) {
		const length = (frame[start]! << 16) | (frame[start + 1]! << 8) | frame[start + 2]!
		if (length === frame.length - start - 3) return decodeBinaryNode(Buffer.from(frame.subarray(start + 3)))
	}

	throw new Error('unrecognised frame')
}

/** The answer to a request for keys. Every device has the same ones, which is fine for whoever only writes to them. */
const answerKeys = (() => {
	const identity = Curve.generateKeyPair()
	const signed = signedKeyPair(identity, 1)
	const preKey = Curve.generateKeyPair()
	const node = (tag: string, content: BinaryNode['content']): BinaryNode => ({ tag, attrs: {}, content })
	const content = [
		node('registration', Buffer.from([0, 0, 0, 1])),
		node('identity', Buffer.from(identity.public)),
		node('skey', [
			node('id', Buffer.from([0, 0, 1])),
			node('value', Buffer.from(signed.keyPair.public)),
			node('signature', Buffer.from(signed.signature))
		]),
		node('key', [node('id', Buffer.from([0, 0, 2])), node('value', Buffer.from(preKey.public))])
	]
	return (request: BinaryNode) =>
		getBinaryNodeChildren(getBinaryNodeChild(request, 'key'), 'user').map(({ attrs }) => ({
			tag: 'user',
			attrs: { jid: attrs.jid! },
			content
		}))
})()

type Statement = { sql: string; hasRun?: boolean; isDone?: boolean }

const MEMBERS = 100

describe.each(DATABASES)('messages with their keys in %s', (_, makeDatabase) => {
	let database: TestDatabase
	let store: AuthStore
	let statements: Statement[] = []
	/** The keys that a message needs and that were not saved yet when it was sent. */
	let early: string[] = []
	let sent: BinaryNode[] = []

	const saves = (sql: string) => /INSERT INTO whatsmeow_(sessions|sender_keys|identity_keys)/.test(sql)

	/** These are saved once the statement has run, others when their transaction is committed. */
	const isOwnCommit = (sql: string) => /^WITH account|^INSERT INTO.* FROM baileys_sql_accounts/.test(sql)

	const setup = async (members: number) => {
		database = await makeDatabase()
		store = await database.openWithHook((sql, when) => {
			if (when === 'before') {
				statements.push({ sql })
			} else {
				const statement = statements.find(statement => statement.sql === sql && !statement.hasRun)!
				statement.hasRun = true
				statement.isDone = !saves(sql) || isOwnCommit(sql)
				// one transaction runs at a time
				if (sql === 'COMMIT') for (const save of statements) if (save.hasRun) save.isDone = true
			}
		})
		const { state, saveCreds } = await store.account('alice')
		pair(state.creds, ME_PN, ME_LID)
		state.creds.registered = true
		await saveCreds()
		const userDevicesCache = new NodeCache({ stdTTL: 300, useClones: false }) as CacheStore
		const participants = Array.from({ length: members }, (_, i) => member(i))
		for (const jid of [...participants, ME_LID, ME_PN]) {
			const { user, server, device = 0 } = jidDecode(jid)!
			await userDevicesCache.set(deviceCacheKey({ user, server }), [{ user, server, device } as FullJid])
		}

		const metadata: GroupMetadata = {
			id: GROUP,
			owner: undefined,
			subject: 'group',
			addressingMode: WAMessageAddressingMode.LID,
			participants: participants.map(id => ({ id, admin: null }))
		}
		const sock = makeSocket({
			...DEFAULT_CONNECTION_CONFIG,
			logger: silent,
			markOnlineOnConnect: false,
			userDevicesCache,
			cachedGroupMetadata: async () => metadata,
			auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, silent) }
		})
		const ws = sock.ws as unknown as FakeSocketClient
		ws.onSend = data => {
			const running = statements.filter(({ sql, isDone }) => !isDone && saves(sql)).map(({ sql }) => sql)
			void decodeFrame(data).then(node => {
				sent.push(node)
				if (node.tag === 'message') early.push(...running)
				if (node.tag !== 'iq') return
				ws.emit(`TAG:${node.attrs.id}`, {
					tag: 'iq',
					attrs: { from: S_WHATSAPP_NET, id: node.attrs.id, type: 'result' },
					content: [{ tag: 'list', attrs: {}, content: answerKeys(node) }]
				})
			})
		}

		return sock
	}

	const reset = () => {
		// what the message before left running
		statements = statements.filter(({ isDone }) => !isDone)
		sent = []
	}

	const commits = () => statements.filter(({ sql }) => sql === 'COMMIT' || isOwnCommit(sql)).length

	beforeEach(() => {
		statements = []
		early = []
		sent = []
	})
	afterEach(async () => {
		await store.close()
		await database.drop()
	})

	it('ask it a few times for each new member of a group, and once for the next message', async () => {
		const sock = await setup(MEMBERS)
		try {
			reset()
			await sock.relayMessage(GROUP, { conversation: 'one' }, { messageId: 'M1' })
			const [message] = sent.filter(({ tag }) => tag === 'message')
			expect(getBinaryNodeChildren(getBinaryNodeChild(message, 'participants'), 'to')).toHaveLength(MEMBERS)
			expect(commits()).toBeLessThanOrEqual(MEMBERS + 30)
			expect(statements.length).toBeLessThanOrEqual((database.dialect === 'postgres' ? 5 : 11) * MEMBERS + 30)
			const { length } = await database.query('SELECT their_id FROM whatsmeow_sessions')
			expect(length).toBe(MEMBERS)
			reset()
			await sock.relayMessage(GROUP, { conversation: 'two' }, { messageId: 'M2' })
			expect(statements).toHaveLength(1)
			expect(early).toEqual([])
		} finally {
			await sock.end(undefined)
		}
	}, 30_000)

	it('ask it together when many chats with a session are written to at once', async () => {
		const sock = await setup(MEMBERS)
		const sendAll = (text: string) =>
			Promise.all(
				Array.from({ length: MEMBERS }, (_, i) =>
					sock.relayMessage(member(i), { conversation: text }, { messageId: text + i })
				)
			)
		try {
			await sendAll('one')
			// for what goes on after the messages were sent
			await delay(200)
			reset()
			await sendAll('two')
			expect(sent.filter(({ tag }) => tag === 'message')).toHaveLength(MEMBERS)
			// Three with one commit, or a few more on a busy machine, where the messages don't all go out at the same moment.
			expect(statements.length).toBeLessThanOrEqual(database.dialect === 'postgres' ? MEMBERS / 4 : 2 * MEMBERS + 30)
			expect(commits()).toBeLessThanOrEqual(MEMBERS / 10)
			expect(early).toEqual([])
		} finally {
			await sock.end(undefined)
		}
	}, 30_000)

	it('ask it three times for a direct message to someone who has a session', async () => {
		const sock = await setup(1)
		try {
			await sock.relayMessage(member(0), { conversation: 'one' }, { messageId: 'M1' })
			await delay(200)
			reset()
			await sock.relayMessage(member(0), { conversation: 'two' }, { messageId: 'M2' })
			expect(sent.filter(({ tag }) => tag === 'message')).toHaveLength(1)
			expect(statements.length).toBeLessThanOrEqual(3)
			expect(commits()).toBe(1)
			expect(early).toEqual([])
		} finally {
			await sock.end(undefined)
		}
	})
})
