import { jest } from '@jest/globals'
import P from 'pino'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { SignalDataSet, SignalKeyStore, WAMessage } from '../../Types'

/** a socket client that never connects */
class FakeSocketClient extends AbstractSocketClient {
	isOpen = true
	isClosed = false
	isClosing = false
	isConnecting = false
	connect() {}
	close() {}
	send(_: Uint8Array | string, cb?: (err?: Error) => void) {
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
const { makeLibSignalRepository } = await import('../../Signal/libsignal')
const { addTransactionCapability, initAuthCreds, makeCacheableSignalKeyStore } = await import('../../Utils/auth-utils')
const { generateSignalPubKey } = await import('../../Utils/crypto')
const { encodeWAMessage } = await import('../../Utils/generics')

const logger = P({ level: 'silent' })
const PN = '15555550100'
const LID = '100000000000001'
const ME = '15555550199:3@s.whatsapp.net'

const memoryStore = () => {
	const rows = new Map<string, any>()
	const store: SignalKeyStore = {
		get: async (type, ids) =>
			Object.fromEntries(ids.filter(id => rows.has(`${type}/${id}`)).map(id => [id, rows.get(`${type}/${id}`)])),
		set: async data => {
			for (const [type, bucket] of Object.entries(data)) {
				for (const [id, value] of Object.entries(bucket!)) {
					if (value === null) rows.delete(`${type}/${id}`)
					else rows.set(`${type}/${id}`, value)
				}
			}
		}
	}
	return store
}

const repositoryOf = (creds: ReturnType<typeof initAuthCreds>, store: SignalKeyStore) => {
	const keys = addTransactionCapability(store, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
	return makeLibSignalRepository({ creds, keys }, logger)
}

/** An account that receives messages, and the devices of a contact that write to it. */
const setup = async () => {
	const store = memoryStore()
	const creds = { ...initAuthCreds(), me: { id: ME, lid: '100000000000099:3@lid', name: 'Test' } }
	let reads: string[] = []
	const counted: SignalKeyStore = {
		...store,
		get: (type, ids) => {
			reads.push(type)
			return store.get(type, ids)
		}
	}
	const messages: WAMessage[] = []
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		logger,
		auth: { creds, keys: makeCacheableSignalKeyStore(counted, logger) },
		markOnlineOnConnect: false
	})
	sock.ev.on('messages.upsert', upsert => messages.push(...upsert.messages))

	/** a device of the contact, with a session to the account */
	const device = async () => {
		const repository = repositoryOf(initAuthCreds(), memoryStore())
		await repository.injectE2ESession({
			jid: ME,
			session: {
				registrationId: creds.registrationId,
				identityKey: generateSignalPubKey(creds.signedIdentityKey.public),
				signedPreKey: {
					keyId: creds.signedPreKey.keyId,
					publicKey: generateSignalPubKey(creds.signedPreKey.keyPair.public),
					signature: creds.signedPreKey.signature
				}
			} as any
		})
		const encrypt = async (text: string) =>
			repository.encryptMessage({ jid: ME, data: encodeWAMessage({ conversation: text }) })
		return {
			encrypt,
			/** The session the account has with this device after its first message. The device then goes on without pre-keys. */
			makeSession: async () => {
				const rows = memoryStore()
				const account = repositoryOf(creds, rows)
				await account.decryptMessage({ jid: `${PN}@s.whatsapp.net`, ...(await encrypt('first')) })
				const reply = await account.encryptMessage({ jid: `${PN}@s.whatsapp.net`, data: Buffer.from('reply') })
				await repository.decryptMessage({ jid: ME, ...reply })
				return (await rows.get('session', [`${PN}.0`]))[`${PN}.0`]!
			}
		}
	}

	let sent = 0
	return {
		sock,
		device,
		save: async (data: SignalDataSet) => store.set(data),
		stored: async (id: string) => !!(await store.get('session', [id]))[id],
		savePair: async (lid = LID) =>
			sock.signalRepository.lidMapping.storeLIDPNMappings([{ pn: `${PN}@s.whatsapp.net`, lid: `${lid}@lid` }]),
		/** gives a message to the socket, and tells its text (undefined if it can't be read) and what the store was asked for */
		receive: async (from: Awaited<ReturnType<typeof device>>, jid: string, alt: string, isStatus = false) => {
			const id = `MESSAGE${++sent}`
			const { type, ciphertext } = await from.encrypt(id)
			reads = []
			sock.ws.emit('CB:message', {
				tag: 'message',
				attrs: {
					id,
					...(isStatus
						? { from: 'status@broadcast', participant: jid, participant_pn: alt }
						: { from: jid, [jid.endsWith('@lid') ? 'sender_pn' : 'sender_lid']: alt }),
					type: 'text',
					t: String(Math.floor(Date.now() / 1000))
				},
				content: [
					{ tag: 'enc', attrs: { type, v: '2' }, content: ciphertext },
					...(isStatus ? [{ tag: 'meta', attrs: { session_scope: 'status' } }] : [])
				]
			})
			const find = () => messages.find(({ key }) => key.id === id)
			for (let i = 0; i < 300 && !find(); i++) {
				await new Promise(resolve => setTimeout(resolve, 10))
				sock.ev.flush()
			}

			return { text: find()?.message?.conversation, isRead: find()?.message?.conversation === id, reads }
		},
		end: () => sock.end(undefined)
	}
}

const PN_JID = `${PN}@s.whatsapp.net`
const LID_JID = `${LID}@lid`

const IDENTITY_CHANGE = {
	tag: 'notification',
	attrs: { id: 'NOTICE', from: PN_JID, lid: LID_JID, type: 'encrypt', t: '1', offline: '1' },
	content: [{ tag: 'identity', attrs: {} }]
}

describe('messages from a sender whose LID is known', () => {
	let account: Awaited<ReturnType<typeof setup>>
	afterEach(async () => account.end())

	it.each([
		['a linked device that writes with its LID', `${LID}:82@lid`, PN_JID],
		['a linked device that writes with its number', `${PN}:82@s.whatsapp.net`, LID_JID],
		['a phone that writes with its number', PN_JID, LID_JID],
		['a phone that writes with its LID', LID_JID, PN_JID]
	])('reads nothing from the store for the next message of %s', async (_, jid, alt) => {
		account = await setup()
		const sender = await account.device()
		expect((await account.receive(sender, jid, alt)).isRead).toBe(true)
		expect(await account.receive(sender, jid, alt)).toMatchObject({ isRead: true, reads: [] })
		expect(await account.receive(sender, jid, alt)).toMatchObject({ isRead: true, reads: [] })
	})

	it('follows a number that gets another LID', async () => {
		account = await setup()
		const [before, after] = [await account.device(), await account.device()]
		await account.receive(before, `${LID}:82@lid`, PN_JID)
		expect((await account.receive(after, '100000000000002:82@lid', PN_JID)).isRead).toBe(true)
		expect(await account.sock.signalRepository.lidMapping.getLIDForPN(PN_JID)).toBe('100000000000002@lid')
		expect(await account.receive(after, '100000000000002:82@lid', PN_JID)).toMatchObject({ isRead: true, reads: [] })
	})

	describe('with another device whose session is under the number', () => {
		let writer: Awaited<ReturnType<typeof account.device>>
		const receive = async () => expect((await account.receive(writer, `${LID}:82@lid`, PN_JID)).isRead).toBe(true)
		const hasMoved = async () => (await account.stored(`${LID}_1.83`)) && !(await account.stored(`${PN}.83`))
		const makeSession = async () => ({ [`${PN}.83`]: await (await account.device()).makeSession() })
		beforeEach(async () => {
			account = await setup()
			writer = await account.device()
			await account.savePair()
		})

		it('moves it with the first message', async () => {
			await account.save({ session: await makeSession(), 'device-list': { [PN]: ['0', '82', '83'] } })
			await receive()
			expect(await hasMoved()).toBe(true)
		})

		it('moves it with the next message when the socket saves it later', async () => {
			await account.save({ 'device-list': { [PN]: ['0', '82', '83'] } })
			await receive()
			await account.sock.authState.keys.set({ session: await makeSession() })
			await receive()
			expect(await hasMoved()).toBe(true)
		})

		it('moves it with the next message when the device is listed later', async () => {
			await account.save({ session: await makeSession(), 'device-list': { [PN]: ['0', '82'] } })
			await receive()
			expect(await hasMoved()).toBe(false)
			await account.sock.authState.keys.set({ 'device-list': { [PN]: ['0', '82', '83'] } })
			await receive()
			expect(await hasMoved()).toBe(true)
			await account.sock.authState.keys.set({ 'device-list': { [PN]: ['0', '82', '83'] } })
			expect(await account.receive(writer, `${LID}:82@lid`, PN_JID)).toMatchObject({ isRead: true, reads: [] })
		})

		it('tries again when the move fails', async () => {
			await account.save({ 'device-list': { [PN]: ['0', '82', '83'] } })
			await receive()
			await account.sock.authState.keys.set({ session: await makeSession() })
			const migrate = jest.spyOn(account.sock.signalRepository, 'migrateSession')
			migrate.mockRejectedValueOnce(new Error('no store'))
			await account.receive(writer, `${LID}:82@lid`, PN_JID)
			expect(await hasMoved()).toBe(false)
			await receive()
			expect(await hasMoved()).toBe(true)
			await receive()
			expect(migrate).toHaveBeenCalledTimes(2)
		})

		it.each([
			['the identity of the contact changes', (ws: any) => ws.emit('CB:notification', IDENTITY_CHANGE)],
			['the connection ends', (ws: any) => ws.emit('close')]
		])('looks for it again when %s', async (_, emit) => {
			await receive()
			await receive()
			const migrate = jest.spyOn(account.sock.signalRepository, 'migrateSession')
			await receive()
			expect(migrate).not.toHaveBeenCalled()
			emit(account.sock.ws)
			await new Promise(resolve => setTimeout(resolve, 100))
			await account.receive(writer, `${LID}:82@lid`, PN_JID)
			expect(migrate).toHaveBeenCalledTimes(1)
		})
	})
})
