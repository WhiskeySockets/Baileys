import { jest } from '@jest/globals'
import P from 'pino'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { AuthenticationState, CacheStore, SignalDataSet, SignalDataTypeMap, WAMessage } from '../../Types'
import type { BinaryNode } from '../../WABinary'

/** never connects, and keeps every frame the socket sends */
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

const { proto } = await import('protococktail')
const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { makeLibSignalRepository } = await import('../../Signal/libsignal')
const { addTransactionCapability, initAuthCreds } = await import('../../Utils/auth-utils')
const { Curve, generateSignalPubKey } = await import('../../Utils/crypto')
const { encodeWAMessage, unpadRandomMax16 } = await import('../../Utils/generics')
const { decodeBinaryNode, getBinaryNodeChild, getBinaryNodeChildren } = await import('../../WABinary')

const GROUP = '120363000000000001@g.us'
const ME_PN = '5511999990000:1@s.whatsapp.net'
const ME_LID = '100000000000000:1@lid'
const ALICE_USER = '100000000000001'
const ALICE = `${ALICE_USER}@lid`

const logger = P({ level: 'silent' })

const makeAuth = () => {
	const rows = new Map<string, unknown>()
	const auth: AuthenticationState = {
		creds: { ...initAuthCreds(), me: { id: ME_PN, lid: ME_LID, name: 'Test User' }, registered: true },
		keys: {
			get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) =>
				Object.fromEntries(ids.filter(id => rows.has(`${type}/${id}`)).map(id => [id, rows.get(`${type}/${id}`)])) as {
					[id: string]: SignalDataTypeMap[T]
				},
			set: async (data: SignalDataSet) => {
				for (const [type, entries] of Object.entries(data)) {
					for (const [id, value] of Object.entries(entries)) {
						if (value === null || value === undefined) rows.delete(`${type}/${id}`)
						else rows.set(`${type}/${id}`, value)
					}
				}
			}
		}
	}
	return { auth, rows }
}

/** handlers run on their own after an event, so look again until the result is there */
const waitFor = async <T>(what: string, read: () => T | undefined | Promise<T | undefined>): Promise<T> => {
	const deadline = Date.now() + 5000
	while (Date.now() < deadline) {
		const value = await read()
		if (value !== undefined) return value
		await new Promise(resolve => setTimeout(resolve, 5))
	}

	throw new Error(`timed out waiting for ${what}`)
}

/** the Noise handshake never runs, so a sent frame is plain: the intro, a length of 3 bytes, then the node */
const decodeSentFrame = async (frame: Uint8Array) => {
	for (const introSize of [0, 4]) {
		const length = (frame[introSize]! << 16) | (frame[introSize + 1]! << 8) | frame[introSize + 2]!
		if (length === frame.length - introSize - 3) return decodeBinaryNode(Buffer.from(frame.subarray(introSize + 3)))
	}

	throw new Error('unrecognised frame')
}

/** Our socket and Alice, who has the same Signal code but no socket. Nothing of the encryption is replaced. */
const setup = async () => {
	const { auth, rows } = makeAuth()
	const preKey = Curve.generateKeyPair()
	rows.set('pre-key/1', preKey)

	const deviceRows = new Map<string, unknown>([[ALICE, [{ user: ALICE_USER, server: 'lid', device: 0 }]]])
	const userDevicesCache: CacheStore = {
		get: <T>(key: string) => deviceRows.get(key) as T | undefined,
		set: (key, value) => void deviceRows.set(key, value),
		del: key => void deviceRows.delete(key),
		flushAll: () => deviceRows.clear()
	}
	deviceRows.set('100000000000000@lid', [{ user: '100000000000000', server: 'lid', device: 1 }])

	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		auth,
		logger,
		markOnlineOnConnect: false,
		userDevicesCache,
		transactionOpts: { maxCommitRetries: 1, delayBetweenTriesMs: 1 },
		cachedGroupMetadata: async () => ({
			id: GROUP,
			subject: 'Test',
			owner: undefined,
			participants: [{ id: ALICE, admin: null }]
		})
	})
	const ws = sock.ws as unknown as FakeSocketClient
	const received: WAMessage[] = []
	sock.ev.on('messages.upsert', ({ messages }) => void received.push(...messages))

	const aliceAuth = makeAuth().auth
	const alice = makeLibSignalRepository(
		{
			creds: aliceAuth.creds,
			keys: addTransactionCapability(aliceAuth.keys, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
		},
		logger
	)
	await alice.injectE2ESession({
		jid: ME_LID,
		session: {
			registrationId: auth.creds.registrationId,
			identityKey: generateSignalPubKey(auth.creds.signedIdentityKey.public),
			signedPreKey: {
				keyId: auth.creds.signedPreKey.keyId,
				publicKey: generateSignalPubKey(auth.creds.signedPreKey.keyPair.public),
				signature: auth.creds.signedPreKey.signature
			},
			preKey: { keyId: 1, publicKey: generateSignalPubKey(preKey.public) }
		}
	})

	const sentNodes = () => Promise.all(ws.sent.map(decodeSentFrame))

	return {
		sock,
		sentNodes,
		/** Alice's message to the group as our socket gets it, with her sender key if we are to have it */
		aliceSends: async (id: string, text: string, withKey: boolean) => {
			const { ciphertext, senderKeyDistributionMessage } = await alice.encryptGroupMessage({
				group: GROUP,
				meId: ALICE,
				data: encodeWAMessage({ conversation: text })
			})
			const content: BinaryNode[] = [{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: ciphertext }]
			if (withKey) {
				const key = await alice.encryptMessage({
					jid: ME_LID,
					data: encodeWAMessage({
						senderKeyDistributionMessage: {
							groupId: GROUP,
							axolotlSenderKeyDistributionMessage: senderKeyDistributionMessage
						}
					})
				})
				content.unshift({ tag: 'enc', attrs: { v: '2', type: key.type }, content: key.ciphertext })
			}

			received.length = 0
			ws.emit('CB:message', {
				tag: 'message',
				attrs: {
					id,
					from: GROUP,
					participant: ALICE,
					addressing_mode: 'lid',
					type: 'text',
					t: Math.floor(Date.now() / 1000).toString()
				},
				content
			})
			const message = await waitFor(`message ${id}`, () => {
				sock.ev.flush()
				return received.find(({ key }) => key.id === id)
			})
			return message.message?.conversation
		},
		/** what Alice can read of our newest message with this ID */
		aliceReads: async (id: string) => {
			const node = (await sentNodes()).filter(({ tag, attrs }) => tag === 'message' && attrs.id === id).at(-1)
			const pairwise = getBinaryNodeChildren(getBinaryNodeChild(node, 'participants'), 'to')
				.filter(({ attrs }) => attrs.jid === ALICE)
				.flatMap(to => getBinaryNodeChildren(to, 'enc'))
			let text: string | null | undefined
			for (const { attrs, content } of [...pairwise, ...getBinaryNodeChildren(node, 'enc')]) {
				const ciphertext = content as Uint8Array
				const plaintext =
					attrs.type === 'skmsg'
						? await alice.decryptGroupMessage({ group: GROUP, authorJid: ME_LID, msg: ciphertext })
						: await alice.decryptMessage({ jid: ME_LID, type: attrs.type as 'msg' | 'pkmsg', ciphertext })
				const message = proto.Message.decode(unpadRandomMax16(plaintext))
				const item = message.senderKeyDistributionMessage
				if (item) await alice.processSenderKeyDistributionMessage({ authorJid: ME_LID, item })
				text = message.conversation || text
			}

			return text
		},
		/** Alice asks for a message again. Returns once ours is sent once more */
		aliceAsksAgainFor: async (id: string) => {
			const copies = async () => (await sentNodes()).filter(n => n.tag === 'message' && n.attrs.id === id).length
			const before = await copies()
			ws.emit('CB:receipt', {
				tag: 'receipt',
				attrs: { id, from: GROUP, participant: ALICE, type: 'retry', t: Math.floor(Date.now() / 1000).toString() },
				content: [{ tag: 'retry', attrs: { count: '1', id, v: '1' } }]
			})
			await waitFor(`resend of ${id}`, async () => ((await copies()) > before ? true : undefined))
		},
		/** the store gives the sender key of this user in another form, as after a restart */
		changeSenderKey: (user: string, change: (row: Uint8Array) => unknown) => {
			const ids = [...rows.keys()].filter(id => id.startsWith(`sender-key/${GROUP}::${user}`))
			expect(ids).toHaveLength(1)
			rows.set(ids[0]!, change(rows.get(ids[0]!) as Uint8Array))
		},
		end: async () => {
			await sock.end(undefined)
			await new Promise(resolve => setImmediate(resolve))
		}
	}
}

/**
 * Sender keys are saved as a Uint8Array. A store that keeps them as plain JSON,
 * or as text, gives back something else after a restart.
 */
const forms: [string, (row: Uint8Array) => unknown][] = [
	['truncated bytes', () => Buffer.from('{"trunc')],
	['an object after plain JSON', row => JSON.parse(JSON.stringify(new Uint8Array(row)))],
	['base64 text', row => Buffer.from(row).toString('base64')],
	['damaged base64 in Buffer JSON', () => ({ type: 'Buffer', data: Buffer.from('damaged').toString('base64') })]
]

describe('a stored sender key that cannot be read', () => {
	it.each(forms)('is replaced by the key the sender gives us again: %s', async (_label, change) => {
		const client = await setup()
		try {
			expect(await client.aliceSends('A1', 'one', true)).toBe('one')
			expect(await client.aliceSends('A2', 'two', false)).toBe('two')
			client.changeSenderKey(ALICE_USER, change)

			expect(await client.aliceSends('A3', 'three', false)).toBeUndefined()
			const receipt = (await client.sentNodes()).find(({ tag, attrs }) => tag === 'receipt' && attrs.id === 'A3')
			expect(receipt?.attrs).toMatchObject({ type: 'retry', to: GROUP, participant: ALICE })

			expect(await client.aliceSends('A4', 'four', true)).toBe('four')
			expect(await client.aliceSends('A5', 'five', false)).toBe('five')
		} finally {
			await client.end()
		}
	})

	it.each(forms)('does not stop us from sending to the group: %s', async (_label, change) => {
		const client = await setup()
		const send = (id: string, conversation: string) =>
			client.sock.relayMessage(GROUP, { conversation }, { messageId: id, useCachedGroupMetadata: true })
		try {
			// this gives us a session with Alice
			await client.aliceSends('A1', 'one', true)
			await send('B1', 'first')
			expect(await client.aliceReads('B1')).toBe('first')
			client.changeSenderKey('100000000000000', change)

			// Alice can open the first message with the replacement, without requesting a resend.
			await send('B2', 'second')
			expect(await client.aliceReads('B2')).toBe('second')
			await client.aliceAsksAgainFor('B2')
			expect(await client.aliceReads('B2')).toBe('second')
			await send('B3', 'third')
			expect(await client.aliceReads('B3')).toBe('third')
		} finally {
			await client.end()
		}
	})

	it('is read when only its private key, which is not needed to receive, is damaged', async () => {
		const client = await setup()
		try {
			await client.aliceSends('A1', 'one', true)
			client.changeSenderKey(ALICE_USER, row => {
				const states = JSON.parse(Buffer.from(row).toString())
				states[0].senderSigningKey.private = { 0: 1 }
				return Buffer.from(JSON.stringify(states))
			})
			expect(await client.aliceSends('A2', 'two', false)).toBe('two')
		} finally {
			await client.end()
		}
	})
})
