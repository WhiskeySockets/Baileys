import { jest } from '@jest/globals'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { SignalDataSet, SignalKeyStore } from '../../Types'

/** In-memory socket client: never connects, records every frame the socket sends */
class FakeSocketClient extends AbstractSocketClient {
	open = true
	onSend = () => {}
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
	connect() {}
	close() {}
	send(_data: Uint8Array | string, cb?: (err?: Error) => void) {
		this.onSend()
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

const turn = () => new Promise<void>(resolve => setImmediate(resolve))

// 5 keys are made at once on the event loop, 812 on the thread pool
describe.each([5, 812])('the upload of %i pre-keys', count => {
	let teardown: (() => Promise<void>) | undefined

	afterEach(async () => {
		await teardown?.()
		teardown = undefined
	})

	const setup = (save: () => Promise<void> = async () => {}) => {
		const events: string[] = []
		const creds = initAuthCreds()
		creds.me = { id: '1234567890:1@s.whatsapp.net', name: 'Test User' }
		const keys: SignalKeyStore = {
			get: async () => ({}),
			set: async (data: SignalDataSet) => {
				await save()
				events.push(`saved ${Object.keys(data['pre-key'] ?? {}).length}`)
			}
		}
		const sock = makeWASocket({
			...DEFAULT_CONNECTION_CONFIG,
			auth: { creds, keys },
			markOnlineOnConnect: false,
			transactionOpts: { maxCommitRetries: 1, delayBetweenTriesMs: 1 }
		})
		teardown = () => sock.end(undefined)
		const ws = sock.ws as unknown as FakeSocketClient
		const sent = new Promise<void>(resolve => {
			ws.onSend = () => {
				events.push('sent')
				resolve()
			}
		})
		return { sock, ws, events, sent, creds: sock.authState.creds }
	}

	it('starts after the keys are saved', async () => {
		const { sock, ws, events, sent, creds } = setup(turn)

		const upload = sock.uploadPreKeys(count).catch(() => {})
		await sent

		expect(events).toEqual([`saved ${count}`, 'sent'])
		// not marked as uploaded before the server confirms
		expect(creds).toMatchObject({ nextPreKeyId: count + 1, firstUnuploadedPreKeyId: 1 })
		ws.open = false
		await sock.end(undefined)
		await upload
	})

	it('does not start if the keys cannot be saved', async () => {
		const { sock, events, creds } = setup(async () => {
			throw new Error('disk full')
		})

		const failure = await sock.uploadPreKeys(count).catch((err: Error) => err.message)

		expect(failure).toBe('disk full')
		expect(events).toEqual([])
		expect(creds.firstUnuploadedPreKeyId).toBe(1)
	})
})

describe('while the pre-keys of an upload are made', () => {
	it('a retry receipt can take a key of the same account', async () => {
		const creds = initAuthCreds()
		creds.me = { id: '1234567890:1@s.whatsapp.net', name: 'Test User' }
		const order: string[] = []
		const set = async (data: SignalDataSet) => {
			order.push(`saved ${Object.keys(data['pre-key'] ?? {}).length}`)
		}

		const sock = makeWASocket({
			...DEFAULT_CONNECTION_CONFIG,
			auth: { creds, keys: { get: async () => ({}), set } },
			markOnlineOnConnect: false
		})

		const upload = sock.uploadPreKeys(812).catch(() => {})
		// the lock that retry receipts and uploads share
		await sock.authState.keys.transaction(async () => {
			order.push('receipt')
		}, creds.me.id)
		expect(order).toEqual(['receipt'])

		await sock.end(undefined)
		await upload
	})

	it('a connection that ends saves and uploads nothing, and gives out no IDs', async () => {
		const set = jest.fn(async () => {})
		const creds = initAuthCreds()
		creds.me = { id: '1234567890:1@s.whatsapp.net', name: 'Test User' }
		const sock = makeWASocket({
			...DEFAULT_CONNECTION_CONFIG,
			auth: { creds, keys: { get: async () => ({}), set } },
			markOnlineOnConnect: false
		})
		const onSend = jest.fn()
		;(sock.ws as unknown as FakeSocketClient).onSend = onSend

		const upload = sock.uploadPreKeys(812).catch((err: Error) => err.message)
		await turn()
		await sock.end(undefined)

		expect(await upload).toContain('connection ended before its pre-keys were made')
		expect(set).not.toHaveBeenCalled()
		expect(onSend).not.toHaveBeenCalled()
		expect(sock.authState.creds).toMatchObject({ nextPreKeyId: 1, firstUnuploadedPreKeyId: 1 })
	})
})
