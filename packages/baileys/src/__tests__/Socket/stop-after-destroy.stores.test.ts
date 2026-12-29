/** Messages that still wait for the database when their socket is destroyed, in stores that also move records to the LID. */
import { jest } from '@jest/globals'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { AuthenticationState, SignalDataType, SignalKeyStore } from '../../Types'
import type { BinaryNode } from '../../WABinary'

/** Connects to nothing. */
class FakeSocketClient extends AbstractSocketClient {
	isOpen = true
	isClosed = false
	isClosing = false
	isConnecting = false
	connect() {}
	close() {
		this.isOpen = false
		this.isClosed = true
	}
	send(_data: Uint8Array | string, cb?: (err?: Error) => void) {
		cb?.()
		return true
	}
}

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { default: makeWASocket } = await import('../../Socket')
const { encodeWAMessage } = await import('../../Utils/generics')
const { DATABASES, dump, silent } = await import('../TestUtils/auth-database')
const { base64, openInBaileys, openInMemory, pair } = await import('../TestUtils/signal-side')

const ME = '111:5@s.whatsapp.net'
const [PN, LID] = ['222:7@s.whatsapp.net', '9222:7@lid']
const GROUP = '120363000000000001@g.us'
const KEY_TABLES = ['whatsmeow_sessions', 'whatsmeow_identity_keys', 'whatsmeow_pre_keys', 'whatsmeow_sender_keys']

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const until = async (isDone: () => boolean) => {
	const giveUpAt = Date.now() + 4_000
	while (!isDone()) {
		if (Date.now() > giveUpAt) throw new Error('waited too long')
		await sleep(2)
	}
}

/** Ends a socket without waiting the 2 seconds that its messages get. */
const pastDeadline = async (end: Promise<void>) => {
	let isDone = false
	void end.finally(() => (isDone = true))
	while (!isDone) {
		jest.advanceTimersByTime(500)
		await new Promise(resolve => setImmediate(resolve))
	}

	await end
}

type Kind = 'direct' | 'group'

/** An account with a message to read, whose keys are under the phone number of the sender or not. */
const prepare = async (make: (typeof DATABASES)[number][1], kind: Kind, isUnderPn: boolean) => {
	const database = await make()
	const sender = openInMemory(false, PN, LID)
	const account = await openInBaileys(database, 'alice')
	pair(account.creds, ME, '9111:5@lid')
	await account.saveCreds()
	const first = await sender.encrypt(ME, 'first', await account.bundle())
	const data = encodeWAMessage({ conversation: 'text' })
	let enc: BinaryNode
	if (kind === 'group') {
		const { ciphertext, senderKeyDistributionMessage } = await sender.repository.encryptGroupMessage({
			group: GROUP,
			meId: LID,
			data
		})
		await account.decryptGroup(GROUP, isUnderPn ? PN : LID, { distribution: base64(senderKeyDistributionMessage) })
		enc = { tag: 'enc', attrs: { type: 'skmsg', v: '2' }, content: ciphertext }
	} else {
		if (isUnderPn) await account.decrypt(PN, first)
		const { type, ciphertext } = await sender.repository.encryptMessage({ jid: ME, data })
		enc = { tag: 'enc', attrs: { type, v: '2' }, content: ciphertext }
	}

	await account.close()

	const node: BinaryNode = {
		tag: 'message',
		attrs: {
			id: 'MSG',
			type: 'text',
			t: '1800000000',
			...(kind === 'group' ? { from: GROUP, participant: LID } : { from: LID })
		},
		content: [enc]
	}
	const store = await database.openStore()
	const visible: string[] = []
	const socks: { end: (error: undefined) => Promise<void> }[] = []
	/** @param wait - runs after each read, before its result is used */
	const connect = async (wait?: (type: SignalDataType) => Promise<void>) => {
		const { state } = await store.account('alice')
		const claim: SignalKeyStore['claim'] = onReplaced => {
			const keys = state.keys.claim!(onReplaced)
			return {
				...keys,
				get: async (type, ids) => {
					const found = await keys.get(type, ids)
					await wait?.(type)
					return found
				}
			}
		}

		const auth: AuthenticationState = { creds: state.creds, keys: { ...state.keys, claim } }
		const sock = makeWASocket({ auth, logger: silent, markOnlineOnConnect: false })
		socks.push(sock)
		sock.ev.on('messages.upsert', ({ messages }) => {
			for (const { message } of messages) if (message?.conversation) visible.push(message.conversation)
		})
		return sock
	}

	const readKeyTables = async () => {
		const tables = await dump(database)
		return Object.fromEntries(KEY_TABLES.map(name => [name, tables[name]!]))
	}

	return {
		node,
		isUnderPn,
		visible,
		connect,
		/** as if another account of the database had met the contact */
		learnLid: () => database.query("INSERT INTO whatsmeow_lid_map (lid, pn) VALUES ('9222', '222')"),
		readKeyTables,
		close: async () => {
			for (const sock of socks) await sock.end(undefined)
			await store.close()
			await database.drop()
		}
	}
}

/** Has a message wait for its first read of `type` until its socket is destroyed. */
const stopAt = async (test: Awaited<ReturnType<typeof prepare>>, type: SignalDataType) => {
	let isArmed = false
	let isWaiting = false
	let release!: () => void
	const released = new Promise<void>(resolve => (release = resolve))
	const sock = await test.connect(async read => {
		if (!isArmed || read !== type) return
		isWaiting = true
		await released
	})
	// opening an account moves all it can, so the LID comes after that
	await test.learnLid()
	const before = await test.readKeyTables()
	const rows = JSON.stringify([before.whatsmeow_sessions, before.whatsmeow_sender_keys])
	expect(rows.includes('222:7')).toBe(test.isUnderPn)
	isArmed = true
	sock.ws.emit('CB:message', test.node)
	try {
		await until(() => isWaiting)
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask', 'Date'] })
		await pastDeadline(sock.end(undefined))
	} finally {
		jest.useRealTimers()
		release()
	}

	await sleep(100)
	return { sock, before }
}

describe.each(DATABASES)('in %s, a message whose socket is destroyed', (_, make) => {
	it.each<[Kind, boolean, SignalDataType]>([
		['direct', false, 'session'],
		['direct', false, 'identity-key'],
		['direct', false, 'pre-key'],
		['direct', true, 'lid-mapping'],
		['direct', true, 'session'],
		['direct', true, 'identity-key'],
		['group', false, 'sender-key'],
		['group', true, 'lid-mapping'],
		['group', true, 'sender-key']
	])(
		'saves no key and is read by the next one (%s, keys under the phone number: %s, waits for %s)',
		async (...args) => {
			const [kind, isUnderPn, type] = args
			const test = await prepare(make, kind, isUnderPn)
			try {
				const { before } = await stopAt(test, type)
				expect(await test.readKeyTables()).toEqual(before)
				expect(test.visible).toEqual([])

				const next = await test.connect()
				next.ws.emit('CB:message', test.node)
				await sleep(100)
				next.ev.flush()
				await until(() => test.visible.length > 0)
				expect(test.visible).toEqual(['text'])
				expect(await test.readKeyTables()).not.toEqual(before)
			} finally {
				await test.close()
			}
		}
	)

	it('leaves the socket able to encrypt, which still moves the session', async () => {
		const test = await prepare(make, 'direct', true)
		try {
			const { sock, before } = await stopAt(test, 'session')
			await sock.signalRepository.encryptMessage({ jid: LID, data: new Uint8Array([1]) })
			const after = await test.readKeyTables()
			expect(after.whatsmeow_sessions).toHaveLength(1)
			expect(before.whatsmeow_sessions![0]).toContain('222:7')
			expect(before.whatsmeow_sessions![0]).not.toContain('9222_1:7')
			expect(after.whatsmeow_sessions![0]).toContain('9222_1:7')
		} finally {
			await test.close()
		}
	})
})
