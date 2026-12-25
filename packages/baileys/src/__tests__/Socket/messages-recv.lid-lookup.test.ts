import { jest } from '@jest/globals'
import P from 'pino'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { SignalDataSet, SignalKeyStore, WAMessage } from '../../Types'

/** fake socket client that never connects and records each frame the socket sends */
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
const { makeLibSignalRepository } = await import('../../Signal/libsignal')
const { default: makeWASocket } = await import('../../Socket')
const { addTransactionCapability, initAuthCreds } = await import('../../Utils/auth-utils')
const { Curve, generateSignalPubKey } = await import('../../Utils/crypto')
const { decodeBinaryNode } = await import('../../WABinary')

const logger = P({ level: 'silent' })
const contact = '2222222222@s.whatsapp.net'
const me = '1111111111@s.whatsapp.net'

const memoryStore = (): SignalKeyStore => {
	const rows = new Map<string, any>()
	return {
		get: async (type, ids) =>
			Object.fromEntries(ids.flatMap(id => (rows.has(`${type}/${id}`) ? [[id, rows.get(`${type}/${id}`)]] : []))),
		set: async (data: SignalDataSet) => {
			for (const [type, records] of Object.entries(data)) {
				for (const [id, value] of Object.entries(records)) {
					if (value === null) rows.delete(`${type}/${id}`)
					else rows.set(`${type}/${id}`, value)
				}
			}
		}
	}
}

/** the Noise handshake never runs, so a sent frame is plain: the intro, a length of 3 bytes, then the node */
const decodeSentFrame = async (frame: Uint8Array) => {
	for (const introSize of [0, 4]) {
		const length = (frame[introSize]! << 16) | (frame[introSize + 1]! << 8) | frame[introSize + 2]!
		if (length === frame.length - introSize - 3) {
			return decodeBinaryNode(Buffer.from(frame.subarray(introSize + 3)))
		}
	}

	throw new Error('unrecognised frame')
}

/** A socket whose lookups of a LID fail while `lookup.fails` is set, and a contact who has a session with it. */
const setup = async () => {
	const creds = initAuthCreds()
	creds.me = { id: '1111111111:1@s.whatsapp.net', name: 'Me' }
	creds.account = {
		details: new Uint8Array(3),
		accountSignatureKey: new Uint8Array(32),
		accountSignature: new Uint8Array(64),
		deviceSignature: new Uint8Array(64)
	}
	const store = memoryStore()
	const lookup = { fails: false }
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		logger,
		markOnlineOnConnect: false,
		auth: { creds, keys: store },
		makeSignalRepository: (auth, log, _, onMappingUpdate) =>
			makeLibSignalRepository(
				auth,
				log,
				async () => {
					if (lookup.fails) throw new Error('lookup failed')
					return []
				},
				onMappingUpdate
			)
	})
	const ws = sock.ws as unknown as FakeSocketClient
	const upserts: WAMessage[] = []
	sock.ev.on('messages.upsert', ({ messages }) => upserts.push(...messages))

	const keys = addTransactionCapability(memoryStore(), logger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
	const bob = makeLibSignalRepository({ creds: initAuthCreds(), keys }, logger)
	const preKey = Curve.generateKeyPair()
	await store.set({ 'pre-key': { 1: preKey } })
	await bob.injectE2ESession({
		jid: me,
		session: {
			registrationId: creds.registrationId,
			identityKey: generateSignalPubKey(creds.signedIdentityKey.public),
			preKey: { keyId: 1, publicKey: generateSignalPubKey(preKey.public) },
			signedPreKey: {
				keyId: creds.signedPreKey.keyId,
				publicKey: generateSignalPubKey(creds.signedPreKey.keyPair.public),
				signature: creds.signedPreKey.signature
			}
		}
	})

	return {
		sock,
		lookup,
		/** the message as the socket reports it, and what the socket answers to the server */
		receive: async (id: string) => {
			const data = Buffer.concat([proto.Message.encode({ conversation: id }).finish(), Buffer.from([1])])
			const { type, ciphertext } = await bob.encryptMessage({ jid: me, data })
			ws.emit('CB:message', {
				tag: 'message',
				attrs: { id, from: contact, type: 'text', t: Math.floor(Date.now() / 1000).toString() },
				content: [{ tag: 'enc', attrs: { v: '2', type }, content: ciphertext }]
			})
			for (let waited = 0; waited < 5000; waited += 10) {
				await new Promise(resolve => setTimeout(resolve, 10))
				sock.ev.flush()
				const message = upserts.find(({ key }) => key.id === id)
				const nodes = await Promise.all(ws.sent.map(decodeSentFrame))
				const answers = nodes.filter(node => node.attrs.id === id).map(({ tag, attrs }) => [tag, attrs.type])
				if (message && answers.length) return { message, answers }
			}

			throw new Error(`no answer to ${id}`)
		}
	}
}

describe('a message from a phone number whose LID cannot be looked up', () => {
	it('is opened with the session of the phone number', async () => {
		const { sock, lookup, receive } = await setup()
		try {
			lookup.fails = true
			for (const id of ['FIRST', 'SECOND']) {
				const { message } = await receive(id)
				expect(message.messageStubParameters ?? []).toEqual([])
				expect(message.message?.conversation).toBe(id)
			}
		} finally {
			await sock.end(undefined)
		}
	})

	it('is asked for again when there is no session', async () => {
		const { sock, lookup, receive } = await setup()
		try {
			await receive('FIRST')
			await sock.signalRepository.deleteSession([contact])
			// the pre-key of the first message is used up, so this one cannot start the session again
			lookup.fails = true
			const { message, answers } = await receive('SECOND')
			expect(message.message).toBeFalsy()
			expect(answers).toEqual([['receipt', 'retry']])
		} finally {
			await sock.end(undefined)
		}
	})

	it('still stops a message to the contact', async () => {
		const { sock, lookup, receive } = await setup()
		try {
			await receive('FIRST')
			lookup.fails = true
			await expect(sock.signalRepository.encryptMessage({ jid: contact, data: Buffer.from('hello') })).rejects.toThrow(
				'lookup failed'
			)
		} finally {
			await sock.end(undefined)
		}
	})
})
