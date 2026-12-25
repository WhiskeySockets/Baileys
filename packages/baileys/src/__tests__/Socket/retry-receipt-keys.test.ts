import { jest } from '@jest/globals'
import P from 'pino'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { SignalDataSet, SignalKeyStore } from '../../Types'
import type { BinaryNode } from '../../WABinary'

/** In-memory socket client that records every frame the socket sends */
class FakeSocketClient extends AbstractSocketClient {
	open = true
	onSend: ((frame: Buffer) => void) | undefined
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
	close() {}
	send(data: Uint8Array | string, cb?: (err?: Error) => void) {
		this.onSend?.(Buffer.from(data as Uint8Array))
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

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/** what `send` gets for a retry receipt; the ID is part of the frame as text */
const ID = 'RETRY-RECEIPT-ID'
const undecryptable: BinaryNode = {
	tag: 'message',
	attrs: { from: '222222222222222:3@lid', id: ID, type: 'text', t: '1700000000' },
	content: [{ tag: 'enc', attrs: { type: 'msg', v: '2' }, content: new Uint8Array([1]) }]
}

/** `save` runs whenever the store is asked to save a pre-key */
const setup = async (save: (ws: FakeSocketClient) => Promise<void> | void) => {
	const creds = initAuthCreds()
	creds.me = { id: '5511999999999:4@s.whatsapp.net', lid: '123456789012345:4@lid', name: 'Me' }
	const steps: string[] = []
	let publicKey: Uint8Array | undefined
	const keys: SignalKeyStore = {
		get: async () => ({}),
		set: async (data: SignalDataSet) => {
			const [pair] = Object.values(data['pre-key'] ?? {})
			if (!pair) return
			publicKey = pair.public
			await save(ws)
			steps.push('saved')
		}
	}
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		logger: P({ level: 'silent' }),
		markOnlineOnConnect: false,
		fireInitQueries: false,
		transactionOpts: { maxCommitRetries: 2, delayBetweenTriesMs: 5 },
		auth: { creds, keys },
		autoConnect: false,
		reconnect: () => 0
	})
	sock.connect().catch(() => {})
	const ws = sock.ws as unknown as FakeSocketClient
	const frames: Buffer[] = []
	ws.onSend = frame => {
		if (!frame.includes(ID)) return
		frames.push(frame)
		steps.push('sent')
	}

	await sleep(20)
	return {
		sock,
		ws,
		steps,
		hasKey: () => frames.map(frame => !!publicKey && frame.includes(Buffer.from(publicKey))),
		teardown: () => sock.end(undefined)
	}
}

describe('the pre-key of a retry receipt', () => {
	it('is saved before the receipt is sent', async () => {
		const { sock, steps, hasKey, teardown } = await setup(async () => void (await sleep(30)))
		try {
			await sock.sendRetryRequest(undecryptable, true)
			expect(steps).toEqual(['saved', 'sent'])
			expect(hasKey()).toEqual([true])
		} finally {
			await teardown()
		}
	})

	it('is left out when it could not be saved', async () => {
		const { sock, steps, hasKey, teardown } = await setup(() => Promise.reject(new Error('disk full')))
		try {
			await sock.sendRetryRequest(undecryptable, true)
			expect(steps).toEqual(['sent'])
			expect(hasKey()).toEqual([false])
		} finally {
			await teardown()
		}
	})

	it('does not make the request fail when the connection ends while it is saved', async () => {
		const { sock, ws, steps, teardown } = await setup(client => {
			client.open = false
		})
		try {
			await expect(sock.sendRetryRequest(undecryptable, true)).resolves.toBeUndefined()
			expect(steps).toEqual(['saved'])
			// without a connection to begin with, it fails as before
			await expect(sock.sendRetryRequest(undecryptable, true)).rejects.toThrow('Connection Closed')
		} finally {
			ws.open = true
			await teardown()
		}
	})

	it('is not sent on the next connection when the socket reconnects while it is saved', async () => {
		const { sock, ws, steps, teardown } = await setup(async client => {
			client.open = false
			client.emit('close')
			await sleep(30)
		})
		try {
			await expect(sock.sendRetryRequest(undecryptable, true)).resolves.toBeUndefined()
			expect(ws.open).toBe(true)
			expect(steps).toEqual(['saved'])
		} finally {
			await teardown()
		}
	})

	it('leaves the message unacked when the socket reconnects while it is saved, so the server sends it again', async () => {
		const { ws, steps, teardown } = await setup(async client => {
			client.open = false
			client.emit('close')
			await sleep(30)
		})
		try {
			ws.emit('CB:message', {
				...undecryptable,
				// the sender has sent it again once, so this retry receipt has keys
				content: [{ tag: 'enc', attrs: { type: 'msg', v: '2', count: '1' }, content: new Uint8Array([1]) }]
			} satisfies BinaryNode)
			await sleep(400)
			expect(ws.open).toBe(true)
			expect(steps).toEqual(['saved'])
		} finally {
			await teardown()
		}
	})

	it('does not hide that the receipt could not be written', async () => {
		const { sock, ws, steps, teardown } = await setup(() => {})
		try {
			ws.onSend = () => {
				ws.open = false
				throw new Error('write failed')
			}

			await expect(sock.sendRetryRequest(undecryptable, true)).rejects.toThrow('write failed')
			expect(steps).toEqual(['saved'])
		} finally {
			ws.onSend = undefined
			await teardown()
		}
	})

	it('makes the request fail when an allocated key is missing', async () => {
		const { sock, steps, teardown } = await setup(() => {})
		try {
			// one key is allocated but not uploaded, and the store doesn't have it
			sock.authState.creds.nextPreKeyId = sock.authState.creds.firstUnuploadedPreKeyId + 1
			await expect(sock.sendRetryRequest(undecryptable, true)).rejects.toThrow()
			expect(steps).toEqual([])
		} finally {
			await teardown()
		}
	})
})
