import { jest } from '@jest/globals'
import { EventEmitter } from 'events'
import P from 'pino'

// Right after pairing, a personal account has no push name until critical_block syncs. The
// presence sent on connect used to be dropped in that window, so the phone kept showing the
// linked device as not connected. WA Web sends <presence type="available"/> with `name` optional.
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

const makeSocket = ({ name, markOnlineOnConnect = true }: { name?: string; markOnlineOnConnect?: boolean }) => {
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		auth: { creds: { ...initAuthCreds(), me: { id: ME, name } }, keys: { get: async () => ({}), set: async () => {} } },
		logger: P({ level: 'silent' }),
		fireInitQueries: false,
		markOnlineOnConnect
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

const sentPresences = async (ws: SyntheticSocket) => {
	const nodes = await Promise.all(ws.sent.map(decodeFrame))
	return nodes.filter(node => node.tag === 'presence')
}

const settle = () => new Promise(resolve => setTimeout(resolve, 20))

describe('presence on connect', () => {
	it('sends available without a name when no push name is known yet', async () => {
		const { sock, ws } = makeSocket({})

		sock.ev.emit('connection.update', { connection: 'open' })
		await settle()

		const presences = await sentPresences(ws)
		expect(presences).toHaveLength(1)
		expect(presences[0]!.attrs).toEqual({ type: 'available' })
		await sock.end(undefined)
	})

	it('sends unavailable without a name when markOnlineOnConnect is off', async () => {
		const { sock, ws } = makeSocket({ markOnlineOnConnect: false })

		sock.ev.emit('connection.update', { connection: 'open' })
		await settle()

		const presences = await sentPresences(ws)
		expect(presences).toHaveLength(1)
		expect(presences[0]!.attrs).toEqual({ type: 'unavailable' })
		await sock.end(undefined)
	})

	it('includes the push name when one is known', async () => {
		const { sock, ws } = makeSocket({ name: 'Synthetic@Name' })

		sock.ev.emit('connection.update', { connection: 'open' })
		await settle()

		const presences = await sentPresences(ws)
		expect(presences).toHaveLength(1)
		expect(presences[0]!.attrs).toEqual({ type: 'available', name: 'SyntheticName' })
		await sock.end(undefined)
	})

	it('reports the socket as online when sending available without a name', async () => {
		const { sock } = makeSocket({})
		const updates: boolean[] = []
		sock.ev.on('connection.update', ({ isOnline }) => {
			if (isOnline !== undefined) updates.push(isOnline)
		})

		await sock.sendPresenceUpdate('available')

		expect(updates).toEqual([true])
		await sock.end(undefined)
	})
})
