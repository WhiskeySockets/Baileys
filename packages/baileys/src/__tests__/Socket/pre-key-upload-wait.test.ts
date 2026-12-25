import { jest } from '@jest/globals'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { BinaryNode } from '../../WABinary'

/** In-memory socket client: never connects, passes on every frame the socket sends */
class FakeSocketClient extends AbstractSocketClient {
	open = true
	onSend: (data: Uint8Array) => void = () => {}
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
	close() {
		this.open = false
	}
	send(data: Uint8Array | string, cb?: (err?: Error) => void) {
		this.onSend(typeof data === 'string' ? Buffer.from(data) : data)
		cb?.()
		return true
	}
}

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const UPLOAD_TIMEOUT = 200
const defaults = { ...(await import('../../Defaults')) }
jest.unstable_mockModule('../../Defaults', () => ({ ...defaults, UPLOAD_TIMEOUT }))

const batch = { ...(await import('../../Utils/pre-key-batch')) }
let otherAccounts = Promise.resolve()
let onKeysMade: (() => Promise<void>) | undefined
let keysMade = 0
jest.unstable_mockModule('../../Utils/pre-key-batch', () => ({
	...batch,
	prepareKeyPairs: async (...args: Parameters<typeof batch.prepareKeyPairs>) => {
		await otherAccounts
		const pairs = await batch.prepareKeyPairs(...args)
		keysMade += pairs.length
		await onKeysMade?.()
		return pairs
	}
}))

const { default: makeWASocket } = await import('../../Socket')
const { initAuthCreds } = await import('../../Utils/auth-utils')
const { Curve, signedKeyPair } = await import('../../Utils/crypto')
const { decodeBinaryNode, getAllBinaryNodeChildren, S_WHATSAPP_NET } = await import('../../WABinary')

/** The Noise handshake never runs, so outgoing frames are unencrypted: [intro][3-byte length][node] */
const decodeSentFrame = async (frame: Uint8Array): Promise<BinaryNode> => {
	const introSize = frame.length - 3 === ((frame[0]! << 16) | (frame[1]! << 8) | frame[2]!) ? 0 : 4
	return decodeBinaryNode(Buffer.from(frame.subarray(introSize + 3)))
}

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

describe('an upload that waits until other accounts have made their pre-keys', () => {
	let teardown: (() => Promise<void>) | undefined

	afterEach(async () => {
		await teardown?.()
		teardown = undefined
		onKeysMade = undefined
		keysMade = 0
		jest.restoreAllMocks()
	})

	const setup = (saved = 0, missingId = '') => {
		const creds = Object.assign(initAuthCreds(), { nextPreKeyId: saved + 1 })
		const pair = creds.noiseKey
		creds.me = { id: '1234567890:1@s.whatsapp.net', name: 'Test User' }
		const set = jest.fn(async () => {})
		const sock = makeWASocket({
			...defaults.DEFAULT_CONNECTION_CONFIG,
			auth: {
				creds,
				keys: {
					get: async (_type, ids) =>
						Object.fromEntries(ids.filter(id => +id <= saved && id !== missingId).map(id => [id, pair as never])),
					set
				}
			},
			markOnlineOnConnect: false
		})
		teardown = () => sock.end(undefined)
		const requests: string[] = []
		;(sock.ws as unknown as FakeSocketClient).onSend = data => {
			void (async () => {
				const { attrs, content } = await decodeSentFrame(data)
				const request = getAllBinaryNodeChildren({ tag: 'iq', attrs, content })[0]!.tag
				requests.push(request)
				const error: BinaryNode = { tag: 'error', attrs: { code: '404', text: 'item-not-found' } }
				sock.ws.emit(`TAG:${attrs.id}`, {
					tag: 'iq',
					attrs: { id: attrs.id!, type: 'result', from: S_WHATSAPP_NET },
					content: request === 'digest' ? [error] : []
				})
			})()
		}

		let finishOthers = () => {}

		otherAccounts = new Promise<void>(resolve => (finishOthers = resolve))
		return { sock, set, requests, finishOthers, creds: sock.authState.creds }
	}

	it('does not run out of time during the wait', async () => {
		const { sock, requests, finishOthers, creds } = setup()

		const upload = sock.uploadPreKeys()
		await pause(2 * UPLOAD_TIMEOUT)
		expect(requests).toEqual([])
		finishOthers()
		await upload

		expect(requests).toEqual(['registration'])
		expect(creds.firstUnuploadedPreKeyId).toBe(defaults.INITIAL_PREKEY_COUNT + 1)
	})

	it('is dropped if it is a repair and the signed key changed during the wait', async () => {
		const { sock, set, requests, finishOthers, creds } = setup()

		const repair = sock.digestKeyBundle()
		while (!requests.length) await pause(5)
		await pause(20)
		sock.ev.emit('creds.update', { signedPreKey: signedKeyPair(creds.signedIdentityKey, 77) })
		finishOthers()
		await repair

		expect(requests).toEqual(['digest'])
		expect(set).not.toHaveBeenCalled()
		expect(creds).toMatchObject({ nextPreKeyId: 1, firstUnuploadedPreKeyId: 1 })
	})

	it('makes no keys for a repair if a whole batch is saved and never arrived', async () => {
		const count = defaults.INITIAL_PREKEY_COUNT
		const { sock, requests, finishOthers, creds } = setup(count)
		finishOthers()

		await sock.digestKeyBundle()

		expect(requests).toEqual(['digest', 'registration'])
		expect(keysMade).toBe(0)
		expect(creds).toMatchObject({ nextPreKeyId: count + 1, firstUnuploadedPreKeyId: count + 1 })
	})

	it.each([
		['upload', defaults.INITIAL_PREKEY_COUNT],
		['upload', 100],
		['repair', defaults.INITIAL_PREKEY_COUNT],
		['repair', 100]
	])('makes a whole batch, a few at a time, if a key is missing: %s after %i saved keys', async (kind, saved) => {
		const count = defaults.INITIAL_PREKEY_COUNT
		const { sock, set, requests, finishOthers, creds } = setup(saved, '5')
		const made = jest.spyOn(Curve, 'generateKeyPair')
		finishOthers()

		await (kind === 'repair' ? sock.digestKeyBundle() : sock.uploadPreKeys())

		expect(requests).toEqual(kind === 'repair' ? ['digest', 'registration'] : ['registration'])
		expect(keysMade).toBe(count)
		// none are made while the lock is held
		expect(made).toHaveBeenCalledTimes(count)
		expect(set).toHaveBeenCalledTimes(1)
		const firstId = creds.nextPreKeyId - count
		if (kind === 'repair') expect(firstId).toBeGreaterThan(saved)
		else expect(firstId).toBe(saved + 1)
		expect(creds.firstUnuploadedPreKeyId).toBe(creds.nextPreKeyId)
	})

	it('still happens if it joined a repair that is dropped', async () => {
		const { sock, requests, finishOthers, creds } = setup()

		const repair = sock.digestKeyBundle()
		while (!requests.length) await pause(5)
		await pause(20)
		const upload = sock.uploadPreKeys()
		sock.ev.emit('creds.update', { signedPreKey: signedKeyPair(creds.signedIdentityKey, 77) })
		finishOthers()
		await Promise.all([repair, upload])

		expect(requests).toEqual(['digest', 'registration'])
		expect(creds.firstUnuploadedPreKeyId).toBe(defaults.INITIAL_PREKEY_COUNT + 1)
	})

	it('does not start again after a dropped repair if the connection ended as well', async () => {
		const { sock, set, requests, finishOthers, creds } = setup()

		const repair = sock.digestKeyBundle().catch(() => {})
		while (!requests.length) await pause(5)
		await pause(20)
		const upload = sock.uploadPreKeys().catch((err: Error) => err.message)
		onKeysMade = async () => {
			onKeysMade = undefined
			await sock.disconnect()
		}

		finishOthers()

		expect(await upload).toContain('connection ended before its pre-keys were made')
		await repair
		expect(set).not.toHaveBeenCalled()
		expect(creds).toMatchObject({ nextPreKeyId: 1, firstUnuploadedPreKeyId: 1 })
	})

	it('is started again by the next connection if its own ended during the wait', async () => {
		const { sock, set, requests, finishOthers } = setup()

		const first = sock.uploadPreKeys().catch((err: Error) => err.message)
		await sock.disconnect()
		void sock.connect().catch(() => {})
		const second = sock.uploadPreKeys()
		finishOthers()

		expect(await first).toContain('connection ended before its pre-keys were made')
		await second
		expect(set).toHaveBeenCalledTimes(1)
		expect(requests).toEqual(['registration'])
	})
})
