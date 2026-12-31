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

const makeSocket = (name: string, markOnlineOnConnect = false) => {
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

	// a presence without a type counts as available, so the name change alone put the account online
	it.each([
		{ markOnlineOnConnect: false, type: 'unavailable' },
		{ markOnlineOnConnect: true, type: 'available' }
	])('keeps the account $type when the name changes', async ({ markOnlineOnConnect, type }) => {
		const { sock, ws } = makeSocket('Old Name', markOnlineOnConnect)

		sock.ev.emit('creds.update', { me: { id: ME, name: 'New@Name' } })
		await settle()

		expect(ws.sent).toHaveLength(1)
		expect((await decodeFrame(ws.sent[0]!)).attrs).toEqual({ type, name: 'NewName' })
		await sock.end(undefined)
	})

	it.each([
		{ markOnlineOnConnect: true, type: 'unavailable' as const },
		{ markOnlineOnConnect: false, type: 'available' as const }
	])('repeats $type when the app chose it after connecting', async ({ markOnlineOnConnect, type }) => {
		const { sock, ws } = makeSocket('Old Name', markOnlineOnConnect)

		await sock.sendPresenceUpdate(type)
		await settle()
		ws.sent = []
		sock.ev.emit('creds.update', { me: { id: ME, name: 'New Name' } })
		await settle()

		expect(ws.sent).toHaveLength(1)
		expect((await decodeFrame(ws.sent[0]!)).attrs).toEqual({ type, name: 'New Name' })
		await sock.end(undefined)
	})
})

describe('chat state', () => {
	it.each([
		{ type: 'composing' as const, tag: 'composing', attrs: {} },
		{ type: 'recording' as const, tag: 'composing', attrs: { media: 'audio' } },
		{ type: 'paused' as const, tag: 'paused', attrs: {} }
	])('sends $type with only the chat, as WhatsApp Web does', async ({ type, tag, attrs }) => {
		for (const to of ['100000000002@s.whatsapp.net', '200000000002@lid', '300000000002@g.us']) {
			const { sock, ws } = makeSocket('Synthetic')

			await sock.sendPresenceUpdate(type, to)

			expect(ws.sent).toHaveLength(1)
			const node = await decodeFrame(ws.sent[0]!)
			expect(node).toMatchObject({ tag: 'chatstate', content: [{ tag, attrs }] })
			expect(node.attrs).toEqual({ to })
			await sock.end(undefined)
		}
	})

	it('rejects without a chat', async () => {
		const { sock, ws } = makeSocket('Synthetic')

		await expect(sock.sendPresenceUpdate('composing')).rejects.toThrow('needs the JID of a chat')

		expect(ws.sent).toHaveLength(0)
		await sock.end(undefined)
	})
})
