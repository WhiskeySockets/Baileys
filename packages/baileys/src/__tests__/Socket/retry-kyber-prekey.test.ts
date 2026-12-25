import { jest } from '@jest/globals'
import {
	createAddress,
	encrypt,
	generateIdentityKeyPair,
	generateRegistrationId,
	processPreKeyBundle,
	type SessionStore,
	type StoredSession
} from 'libsignal'
import P from 'pino'
import { proto } from 'protococktail'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { WAMessage } from '../../Types'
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

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { initAuthCreds } = await import('../../Utils/auth-utils')
const { Curve, generateSignalPubKey } = await import('../../Utils/crypto')
const { decodeBinaryNode, getBinaryNodeChild } = await import('../../WABinary')

const SENDER = '222222222222222@lid'
const MESSAGE_ID = 'KYBER_1'
const ME = createAddress('me', 4)

const decodeSentFrame = async (frame: Uint8Array): Promise<BinaryNode> => {
	for (const introSize of [0, 4]) {
		const length = (frame[introSize]! << 16) | (frame[introSize + 1]! << 8) | frame[introSize + 2]!
		if (length === frame.length - introSize - 3) {
			return decodeBinaryNode(Buffer.from(frame.subarray(introSize + 3)))
		}
	}

	throw new Error('unrecognised frame')
}

/** A contact's device that starts a session with us and encrypts `text`. */
const makeSender = async (creds: ReturnType<typeof initAuthCreds>, preKey: Uint8Array) => {
	const sessions = new Map<string, StoredSession | null>()
	const store: SessionStore = {
		getLocalIdentity: () => local,
		loadSession: id => sessions.get(id),
		loadIdentity: () => undefined,
		loadPreKey: () => undefined,
		loadSignedPreKey: () => undefined,
		commit: writes => {
			for (const [id, row] of Object.entries(writes.sessions ?? {})) sessions.set(id, row)
		}
	}
	const local = { identityKeyPair: generateIdentityKeyPair(), registrationId: generateRegistrationId() }
	await processPreKeyBundle(store, ME, {
		registrationId: creds.registrationId,
		identityKey: generateSignalPubKey(creds.signedIdentityKey.public),
		signedPreKey: {
			keyId: creds.signedPreKey.keyId,
			publicKey: generateSignalPubKey(creds.signedPreKey.keyPair.public),
			signature: creds.signedPreKey.signature
		},
		preKey: { keyId: 1, publicKey: generateSignalPubKey(preKey) }
	})
	return async (text: string) => {
		const plaintext = proto.Message.encode({ conversation: text }).finish()
		return encrypt(store, ME, Buffer.concat([plaintext, Buffer.alloc(3, 3)]))
	}
}

/** What a sender with post-quantum sessions adds to the prekey message. */
const withKyber = (ciphertext: Uint8Array) =>
	Buffer.concat([ciphertext, Buffer.from([0x38, 9, 0x42, 0xa0, 0x0c]), Buffer.alloc(1568, 3)])

const messageNode = (type: string, ciphertext: Uint8Array, count?: number): BinaryNode => ({
	tag: 'message',
	attrs: { from: SENDER, id: MESSAGE_ID, type: 'text', t: String(Math.floor(Date.now() / 1000)), notify: 'x' },
	content: [{ tag: 'enc', attrs: { v: '2', type, ...(count ? { count: String(count) } : {}) }, content: ciphertext }]
})

describe('a message that names a Kyber pre-key', () => {
	it('is asked for again without offering Kyber keys, and the classic copy opens', async () => {
		const creds = initAuthCreds()
		creds.me = { id: '5511999999999:4@s.whatsapp.net', lid: '123456789012345:4@lid', name: 'Me' }
		creds.account = { details: Buffer.alloc(1), accountSignatureKey: Buffer.alloc(32), deviceSignature: Buffer.alloc(64) }
		// Pre-key 1 is already published, so the retry receipt must offer a later one.
		const preKey = Curve.generateKeyPair()
		creds.nextPreKeyId = 2
		creds.firstUnuploadedPreKeyId = 2
		const rows = new Map<string, unknown>([['pre-key/1', preKey]])
		const sock = makeWASocket({
			...DEFAULT_CONNECTION_CONFIG,
			logger: P({ level: 'silent' }),
			markOnlineOnConnect: false,
			auth: {
				creds,
				keys: {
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
			}
		})
		const messages: WAMessage[] = []
		sock.ev.on('messages.upsert', update => messages.push(...update.messages))
		const [handleMessage] = sock.ws.listeners('CB:message') as ((node: BinaryNode) => Promise<void>)[]
		const ws = sock.ws as unknown as FakeSocketClient
		const sentFor = async (tag: string) => {
			const nodes = await Promise.all(ws.sent.map(decodeSentFrame))
			return nodes.filter(node => node.tag === tag && node.attrs.id === MESSAGE_ID)
		}

		const until = async (done: () => Promise<boolean> | boolean) => {
			for (let waited = 0; waited < 3000 && !(await done()); waited += 10) {
				await new Promise(resolve => setTimeout(resolve, 10))
			}
		}

		try {
			const send = await makeSender(creds, preKey.public)
			const first = await send('hello')
			expect(first.type).toBe('pkmsg')

			await handleMessage!(messageNode('pkmsg', withKyber(first.ciphertext)))
			await until(async () => (await sentFor('receipt')).length === 1)
			await handleMessage!(messageNode('pkmsg', withKyber(first.ciphertext), 1))
			await until(async () => (await sentFor('receipt')).length === 2)

			const receipts = await sentFor('receipt')
			expect(receipts.map(({ attrs }) => attrs.type)).toEqual(['retry', 'retry'])
			expect(receipts.map(node => getBinaryNodeChild(node, 'retry')?.attrs.count)).toEqual(['1', '2'])
			expect(await sentFor('ack')).toEqual([])
			// Our key bundle has no Kyber key, so the sender starts a classic session.
			expect(getBinaryNodeChild(receipts[0], 'keys')).toBeUndefined()
			const keys = getBinaryNodeChild(receipts[1], 'keys')!
			expect((keys.content as BinaryNode[]).map(({ tag }) => tag)).toEqual([
				'type',
				'identity',
				'key',
				'skey',
				'device-identity'
			])
			// Nothing was used up or stored.
			expect(rows.has('pre-key/1')).toBe(true)
			expect([...rows.keys()].filter(id => id.startsWith('session/'))).toEqual([])

			await handleMessage!(messageNode('pkmsg', first.ciphertext, 2))
			await until(() => messages.some(({ message }) => message?.conversation === 'hello'))
			expect(messages.some(({ message }) => message?.conversation === 'hello')).toBe(true)
			expect(rows.has('pre-key/1')).toBe(false)
		} finally {
			await sock.end(undefined)
		}
	})
})
