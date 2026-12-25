import { jest } from '@jest/globals'
import P from 'pino'
import { AbstractSocketClient } from '../../Socket/Client/types'
import { type BinaryNode, decodeBinaryNode } from '../../WABinary'

class FakeSocketClient extends AbstractSocketClient {
	sent: BinaryNode[] = []
	open = true
	get isOpen() {
		return this.open
	}
	get isClosed() {
		return !this.open
	}
	get isClosing() {
		return false
	}
	get isConnecting() {
		return false
	}
	connect() {
		this.open = true
	}
	async close() {
		this.open = false
	}
	send(data: Uint8Array | string, cb?: (err?: Error) => void) {
		cb?.()
		void decodeBinaryNode(Buffer.from(data as Uint8Array))
			.then(node => this.sent.push(node))
			.catch(() => {})
		return true
	}
}

let nextFrames: BinaryNode[] = []

jest.unstable_mockModule('../../Utils/noise-handler', () => ({
	verifyNoiseCertificateChain: () => {},
	makeNoiseHandler: () => ({
		encodeFrame: (data: Uint8Array) => data,
		decodeFrame: async (_data: Uint8Array, onFrame: (frame: BinaryNode) => void) => {
			const frames = nextFrames
			nextFrames = []
			for (const frame of frames) onFrame(frame)
		}
	})
}))

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { encodeWAMessage } = await import('../../Utils/generics')
const { addTransactionCapability, initAuthCreds } = await import('../../Utils/auth-utils')
const { Curve, generateSignalPubKey } = await import('../../Utils/crypto')
const { makeLibSignalRepository } = await import('../../Signal/libsignal')
const { makeSession } = await import('../TestUtils/session')

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

const setup = async () => {
	const { state, clear } = await makeSession()
	state.creds.me = { id: '15550000001:1@s.whatsapp.net', lid: '9990001:1@lid', name: 'Test' }
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		auth: state,
		logger: P({ level: 'silent' }),
		markOnlineOnConnect: false,
		fireInitQueries: false
	})
	return {
		sock,
		deliver: (...frames: BinaryNode[]) => {
			nextFrames = frames
			sock.ws.emit('message', Buffer.alloc(1))
		},
		teardown: async () => {
			await sock.end(undefined)
			await clear()
		}
	}
}

const textMessage = (id: string): BinaryNode => ({
	tag: 'message',
	attrs: { id, from: '9990002@lid', type: 'text', t: '1700000000' },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: Buffer.from(id) }]
})

describe('live messages behind the offline backlog', () => {
	it('reads the backlog of a group before a live message that needs the same sender key', async () => {
		const { sock, deliver, teardown } = await setup()
		try {
			const group = '120363000000000001@g.us'
			const aliceJid = '9990002@lid'
			const { creds, keys } = sock.authState
			const preKey = Curve.generateKeyPair()
			await keys.set({ 'pre-key': { 1: preKey } })

			const rows = new Map<string, unknown>()
			const aliceCreds = initAuthCreds()
			aliceCreds.me = { id: '15550000002@s.whatsapp.net', lid: aliceJid }
			const logger = P({ level: 'silent' })
			const alice = makeLibSignalRepository(
				{
					creds: aliceCreds,
					keys: addTransactionCapability(
						{
							get: async (type, ids) =>
								Object.fromEntries(
									ids.filter(id => rows.has(`${type}:${id}`)).map(id => [id, rows.get(`${type}:${id}`)])
								) as never,
							set: async data => {
								for (const [type, bucket] of Object.entries(data)) {
									for (const [id, value] of Object.entries(bucket ?? {})) rows.set(`${type}:${id}`, value)
								}
							}
						},
						logger,
						{ maxCommitRetries: 1, delayBetweenTriesMs: 1 }
					)
				},
				logger
			)
			await alice.injectE2ESession({
				jid: creds.me!.lid!,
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

			const groupMessage = async (id: string, { withKey = false, offline = false } = {}): Promise<BinaryNode> => {
				const { ciphertext, senderKeyDistributionMessage } = await alice.encryptGroupMessage({
					group,
					meId: aliceJid,
					data: encodeWAMessage({ conversation: id })
				})
				const content: BinaryNode[] = [{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: ciphertext }]
				if (withKey) {
					const key = await alice.encryptMessage({
						jid: creds.me!.lid!,
						data: encodeWAMessage({
							senderKeyDistributionMessage: {
								groupId: group,
								axolotlSenderKeyDistributionMessage: senderKeyDistributionMessage
							}
						})
					})
					content.unshift({ tag: 'enc', attrs: { v: '2', type: key.type }, content: key.ciphertext })
				}

				return {
					tag: 'message',
					attrs: {
						id,
						from: group,
						participant: aliceJid,
						type: 'text',
						t: '1700000000',
						...(offline ? { offline: '1' } : {})
					},
					content
				}
			}

			const received: string[] = []
			sock.ev.on('messages.upsert', ({ messages }) =>
				received.push(...messages.map(({ key, message }) => `${key.id} ${message?.conversation ?? 'unreadable'}`))
			)
			await sleep(20)
			const backlog = [
				await groupMessage('OLD-1', { withKey: true, offline: true }),
				await groupMessage('OLD-2', { offline: true }),
				await groupMessage('OLD-3', { offline: true })
			]
			const live = await groupMessage('LIVE')
			// the backlog waits for an older message of the same person, whose decryption takes a while
			const { decryptMessage } = sock.signalRepository
			let isFirst = true
			sock.signalRepository.decryptMessage = async opts => {
				if (isFirst) {
					isFirst = false
					await sleep(100)
					return encodeWAMessage({ conversation: 'OLDEST' })
				}

				return decryptMessage(opts)
			}

			const oldest = textMessage('OLDEST')
			oldest.attrs.offline = '1'
			deliver(oldest, ...backlog, live)
			await sleep(50)
			// what the sender answers when the live message could not be read
			deliver(await groupMessage('LIVE-2', { withKey: true }))
			for (let i = 0; i < 100 && received.length < 6; i++) await sleep(10)
			await sleep(150)

			expect(received).toEqual(['OLDEST', 'OLD-1', 'OLD-2', 'OLD-3', 'LIVE', 'LIVE-2'].map(id => `${id} ${id}`))
		} finally {
			await teardown()
		}
	})

	it('answers a live status at once, also when the backlog has one of the same sender', async () => {
		const { sock, deliver, teardown } = await setup()
		try {
			const status = (id: string, offline: boolean): BinaryNode => ({
				tag: 'status',
				attrs: {
					id,
					from: 'status@broadcast',
					participant: '9990002@lid',
					type: 'text',
					t: '1700000000',
					...(offline ? { offline: '1' } : {})
				},
				content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: Buffer.from(id) }]
			})
			let finishOldest!: () => void
			const oldestDone = new Promise<void>(resolve => (finishOldest = resolve))
			sock.signalRepository.decryptMessage = async ({ ciphertext }) => {
				const id = Buffer.from(ciphertext).toString()
				if (id === 'OLDEST') await oldestDone
				return encodeWAMessage({ conversation: id }) as Uint8Array
			}

			const received: string[] = []
			sock.ev.on('messages.upsert', ({ messages }) => received.push(...messages.map(({ key }) => key.id!)))
			const answered = () =>
				(sock.ws as unknown as FakeSocketClient).sent
					.map(({ attrs }) => attrs.id)
					.filter(id => ['OLDEST', 'OLD-STATUS', 'LIVE-STATUS'].includes(id!))
			await sleep(20)
			const oldest = textMessage('OLDEST')
			oldest.attrs.offline = '1'
			deliver(oldest, status('OLD-STATUS', true), status('LIVE-STATUS', false))
			await sleep(100)
			expect(answered()).toEqual(['LIVE-STATUS'])

			finishOldest()
			for (let i = 0; i < 100 && received.length < 3; i++) await sleep(10)
			expect([...received].sort()).toEqual(['LIVE-STATUS', 'OLD-STATUS', 'OLDEST'])
		} finally {
			await teardown()
		}
	})
})
