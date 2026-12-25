/// <reference lib="es2021.weakref" />
import { jest } from '@jest/globals'
import { setFlagsFromString } from 'v8'
import { runInNewContext } from 'vm'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { KeyPair, SignalDataSet, SignalKeyStore } from '../../Types'
import type { BinaryNode } from '../../WABinary'

/** In-memory socket client: never connects, records every frame the socket sends */
class FakeSocketClient extends AbstractSocketClient {
	sent: Uint8Array[] = []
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
	connect() {}
	close() {}
	send(data: Uint8Array | string, cb?: (err?: Error) => void) {
		this.sent.push(typeof data === 'string' ? Buffer.from(data) : data)
		cb?.()
		return true
	}
}

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { DEFAULT_CONNECTION_CONFIG, UPLOAD_TIMEOUT } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { initAuthCreds, makeCacheableSignalKeyStore } = await import('../../Utils/auth-utils')
const { decodeBinaryNode, S_WHATSAPP_NET } = await import('../../WABinary')

/** The Noise handshake never runs, so outgoing frames are unencrypted: [intro][3-byte length][node] */
const decodeSentFrame = async (frame: Uint8Array): Promise<BinaryNode> => {
	const introSize = frame.length - 3 === ((frame[0]! << 16) | (frame[1]! << 8) | frame[2]!) ? 0 : 4
	return decodeBinaryNode(Buffer.from(frame.subarray(introSize + 3)))
}

describe('the pre-key upload timer', () => {
	let teardown: (() => Promise<void>) | undefined

	afterEach(async () => {
		await teardown?.()
		teardown = undefined
		jest.restoreAllMocks()
	})

	const setup = (keys: SignalKeyStore = { get: async () => ({}), set: async () => {} }) => {
		const creds = initAuthCreds()
		creds.me = { id: '1234567890:1@s.whatsapp.net', name: 'Test User' }
		const sock = makeWASocket({ ...DEFAULT_CONNECTION_CONFIG, auth: { creds, keys }, markOnlineOnConnect: false })
		teardown = () => sock.end(undefined)
		const ws = sock.ws as unknown as FakeSocketClient

		/** Waits for the upload, then confirms it like the server does */
		const confirmUpload = async () => {
			for (const deadline = Date.now() + 10_000; Date.now() < deadline; ) {
				const [frame] = ws.sent
				if (frame) {
					const { attrs } = await decodeSentFrame(frame)
					ws.sent = []
					sock.ws.emit(`TAG:${attrs.id}`, {
						tag: 'iq',
						attrs: { id: attrs.id!, type: 'result', from: S_WHATSAPP_NET }
					})
					return
				}

				await new Promise(resolve => setTimeout(resolve, 5))
			}

			throw new Error('the upload was not sent')
		}

		return { sock, ws, confirmUpload }
	}

	const isUploadTimer = ([callback]: unknown[]) => String(callback).includes('Pre-key upload timeout')

	/** Counts the upload timers started from now on, and those nobody cleared */
	const trackUploadTimers = () => {
		const started = jest.spyOn(globalThis, 'setTimeout')
		const cleared = jest.spyOn(globalThis, 'clearTimeout')
		return () => {
			const timers = started.mock.results
				.filter((_, i) => isUploadTimer(started.mock.calls[i]!))
				.map(({ value }) => value)
			const clearedTimers = new Set<unknown>(cleared.mock.calls.map(([timer]) => timer))
			return { started: timers.length, running: timers.filter(timer => !clearedTimers.has(timer)).length }
		}
	}

	it('stops once the upload is confirmed', async () => {
		const { sock, confirmUpload } = setup()
		const uploadTimers = trackUploadTimers()

		await Promise.all([sock.uploadPreKeys(5), confirmUpload()])

		expect(uploadTimers()).toEqual({ started: 1, running: 0 })
	})

	it('stops once the upload fails', async () => {
		const { sock, ws } = setup()
		const uploadTimers = trackUploadTimers()
		ws.open = false

		await expect(sock.uploadPreKeys(5)).rejects.toThrow('socket closed mid-upload')

		expect(uploadTimers()).toEqual({ started: 1, running: 0 })
	})

	it('still ends an upload the server never confirms', async () => {
		const { sock, ws } = setup()
		const started = jest.spyOn(globalThis, 'setTimeout')

		// Bun's `rejects` blocks until the promise settles, so catch the error instead
		const failure = sock.uploadPreKeys(5).catch((err: unknown) => err)
		const [onTimeout, delay] = started.mock.calls.find(isUploadTimer)!
		expect(delay).toBe(UPLOAD_TIMEOUT)
		// end the wait now instead of after 30 seconds
		onTimeout()
		expect(await failure).toMatchObject({ message: 'Pre-key upload timeout', output: { statusCode: 408 } })

		// the upload itself goes on after the timeout; its next retry finds the socket closed
		ws.open = false
	})

	// needs V8's garbage collector
	const itOnNode = process.versions.bun === undefined ? it : it.skip

	itOnNode('does not keep the uploaded keys in memory', async () => {
		setFlagsFromString('--expose-gc')
		const gc = runInNewContext('gc') as () => void
		const uploaded: WeakRef<Uint8Array>[] = []
		const { sock, confirmUpload } = setup({
			get: async () => ({}),
			set: async (data: SignalDataSet) => {
				for (const pair of Object.values(data['pre-key'] ?? {})) {
					uploaded.push(new WeakRef(pair!.public))
				}
			}
		})

		await Promise.all([sock.uploadPreKeys(5), confirmUpload()])
		expect(uploaded).toHaveLength(5)

		for (let i = 0; i < 20 && uploaded.some(key => key.deref()); i++) {
			await new Promise(resolve => setTimeout(resolve, 10))
			gc()
		}

		expect(uploaded.filter(key => key.deref())).toHaveLength(0)
	})
})

describe('the key cache around a pre-key upload', () => {
	let teardown: (() => Promise<void>) | undefined

	afterEach(async () => {
		await teardown?.()
		teardown = undefined
	})

	const setup = () => {
		const records: { [id: string]: KeyPair } = {}
		const reads: string[][] = []
		const store: SignalKeyStore = {
			get: async (type, ids) => {
				if (type !== 'pre-key') return {}
				reads.push(ids)
				return Object.fromEntries(ids.flatMap(id => (records[id] ? [[id, records[id]]] : []))) as never
			},
			set: async data => {
				for (const [id, pair] of Object.entries(data['pre-key'] ?? {})) {
					if (pair) records[id] = pair
					else delete records[id]
				}
			}
		}
		const creds = initAuthCreds()
		creds.me = { id: '1234567890:1@s.whatsapp.net', name: 'Test User' }
		const sock = makeWASocket({
			...DEFAULT_CONNECTION_CONFIG,
			auth: { creds, keys: makeCacheableSignalKeyStore(store) },
			markOnlineOnConnect: false
		})
		teardown = () => sock.end(undefined)
		const ws = sock.ws as unknown as FakeSocketClient
		const sentUpload = async () => {
			for (const deadline = Date.now() + 10_000; Date.now() < deadline; ) {
				const [frame] = ws.sent.splice(0, 1)
				if (frame) return decodeSentFrame(frame)
				await new Promise(resolve => setTimeout(resolve, 5))
			}

			throw new Error('the upload was not sent')
		}

		const confirm = ({ attrs }: BinaryNode) =>
			sock.ws.emit(`TAG:${attrs.id}`, {
				tag: 'iq',
				attrs: { id: attrs.id!, type: 'result', from: S_WHATSAPP_NET }
			})
		return { sock, ws, records, reads, sentUpload, confirm }
	}

	it('keeps the keys until WhatsApp has them, then reads only the one that is used', async () => {
		const { sock, records, reads, sentUpload, confirm } = setup()
		const upload = sock.uploadPreKeys(100)
		const node = await sentUpload()
		await sock.authState.keys.get('pre-key', ['1', '100'])
		expect(reads).toEqual([])

		confirm(node)
		await upload
		expect((await sock.authState.keys.get('pre-key', ['70']))['70']).toEqual(records['70'])
		expect(reads).toEqual([['70']])

		// using it up, as a message with a new session does
		await sock.authState.keys.transaction(async () => {
			await sock.authState.keys.get('pre-key', ['70'])
			await sock.authState.keys.set({ 'pre-key': { '70': null } })
		}, 'use')
		expect(reads).toEqual([['70']])
		expect(records['70']).toBeUndefined()
	})

	it('does not read the keys again after an upload that failed', async () => {
		const { sock, ws, reads, sentUpload, confirm } = setup()
		ws.open = false
		expect(await sock.uploadPreKeys(100).catch((err: unknown) => err)).toMatchObject({
			message: 'socket closed mid-upload, deferring to reconnect'
		})

		ws.open = true
		const upload = sock.uploadPreKeys(100)
		confirm(await sentUpload())
		await upload
		expect(reads).toEqual([])
	})
})
