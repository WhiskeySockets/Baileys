import { jest } from '@jest/globals'
import { EventEmitter } from 'events'
import P from 'pino'

// A partial creds.update (no `me`) used to send <presence name={undefined}/>. The encoder drops
// undefined attributes, so a bare <presence/> went out, which the server reads as "available":
// the account showed online and the phone stopped getting push notifications (#2553).
class SyntheticSocket extends EventEmitter {
	sent: Buffer[] = []
	isOpen = true
	isClosed = false
	isClosing = false
	isConnecting = false
	connect() {}
	async close() {
		this.isOpen = false
	}
	send(bytes: Uint8Array, done?: (error?: Error) => void) {
		this.sent.push(Buffer.from(bytes))
		done?.()
		return true
	}
}

jest.unstable_mockModule('../../Socket/Client/websocket', () => ({ WebSocketClient: SyntheticSocket }))

const { default: makeWASocket } = await import('../../Socket')
const { DEFAULT_CONNECTION_CONFIG, NOISE_WA_HEADER } = await import('../../Defaults')
const { initAuthCreds } = await import('../../Utils/auth-utils')
const { decodeBinaryNode } = await import('../../WABinary')

const ME = '100000000001:1@s.whatsapp.net'

const makeSocket = (name: string) => {
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		auth: { creds: { ...initAuthCreds(), me: { id: ME, name } }, keys: { get: async () => ({}), set: async () => {} } },
		logger: P({ level: 'silent' }),
		markOnlineOnConnect: false
	})
	const ws = sock.ws as unknown as SyntheticSocket
	ws.sent = []
	return { sock, ws }
}

// no noise transport is negotiated here, so frames are [intro header?][3-byte length][plain node]
const decodeFrame = async (frame: Buffer) => {
	const intro = Buffer.from(NOISE_WA_HEADER)
	const body = frame.subarray(0, intro.length).equals(intro) ? frame.subarray(intro.length) : frame
	return decodeBinaryNode(body.subarray(3))
}

const settle = () => new Promise(resolve => setTimeout(resolve, 20))

describe('presence on creds.update', () => {
	it('does not send presence for an update that carries no `me`', async () => {
		const { sock, ws } = makeSocket('Synthetic')

		sock.ev.emit('creds.update', { lastAccountSyncTimestamp: 1 })
		await settle()

		expect(ws.sent).toHaveLength(0)
		await sock.end(undefined)
	})

	it('does not send presence when `me` carries no name', async () => {
		const { sock, ws } = makeSocket('Synthetic')

		sock.ev.emit('creds.update', { me: { id: ME } })
		await settle()

		expect(ws.sent).toHaveLength(0)
		await sock.end(undefined)
	})

	it('does not send presence when the push name is unchanged', async () => {
		const { sock, ws } = makeSocket('Synthetic')

		sock.ev.emit('creds.update', { me: { id: ME, name: 'Synthetic' } })
		await settle()

		expect(ws.sent).toHaveLength(0)
		await sock.end(undefined)
	})

	it('announces a new push name with the name attribute set', async () => {
		const { sock, ws } = makeSocket('Old Name')

		sock.ev.emit('creds.update', { me: { id: ME, name: 'New Name' } })
		await settle()

		expect(ws.sent).toHaveLength(1)
		const node = await decodeFrame(ws.sent[0]!)
		expect(node.tag).toBe('presence')
		expect(node.attrs.name).toBe('New Name')
		await sock.end(undefined)
	})
})
