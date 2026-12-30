import { jest } from '@jest/globals'
import P from 'pino'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { UserFacingSocketConfig } from '../../Types'

/** In-memory socket client: never connects */
class FakeSocketClient extends AbstractSocketClient {
	get isOpen() {
		return true
	}
	get isClosed() {
		return false
	}
	get isClosing() {
		return false
	}
	get isConnecting() {
		return false
	}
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

const { default: makeWASocket } = await import('../../Socket')
const { initAuthCreds } = await import('../../Utils/auth-utils')
const { unixTimestampSeconds } = await import('../../Utils/generics')
const { getSentUploads } = await import('../../Utils/sent-uploads')

const makeSocket = (config: Partial<UserFacingSocketConfig> = {}) => {
	const creds = initAuthCreds()
	creds.me = { id: '5511999999999:4@s.whatsapp.net', name: 'Me' }
	return makeWASocket({
		logger: P({ level: 'silent' }),
		auth: { creds, keys: { get: async () => ({}), set: async () => {} } },
		...config
	})
}

describe('uploads a socket remembers', () => {
	const sockets: ReturnType<typeof makeSocket>[] = []
	const open = (config?: Partial<UserFacingSocketConfig>) => {
		const sock = makeSocket(config)
		sockets.push(sock)
		return sock
	}

	afterEach(async () => {
		await Promise.all(sockets.splice(0).map(sock => sock.end(undefined)))
	})

	it('are its own', () => {
		const uploads = getSentUploads(open().waUploadToServer)
		expect(uploads).toBeDefined()
		expect(getSentUploads(open().waUploadToServer)).not.toBe(uploads)
	})

	it('are none with reuseUploads: false', () => {
		expect(getSentUploads(open({ reuseUploads: false }).waUploadToServer)).toBeUndefined()
	})

	it('are dropped when a message asks for its file to be uploaded again', async () => {
		const sock = open()
		const uploads = getSentUploads(sock.waUploadToServer)!
		for (const name of ['lost', 'kept']) {
			uploads.start(name)!({
				file: { directPath: `/v/${name}`, mediaKeyTimestamp: unixTimestampSeconds() },
				details: {}
			})
		}

		const message = {
			imageMessage: { mediaKey: new Uint8Array(32), directPath: '/v/lost', url: 'https://mmg.whatsapp.net/v/lost' }
		}
		// it waits for the phone, which never answers here
		void sock
			.updateMediaMessage({ key: { id: 'A', remoteJid: '1@s.whatsapp.net', fromMe: true }, message })
			.catch(() => {})
		expect(uploads.find('lost')).toBeUndefined()
		await expect(uploads.find('kept')).resolves.toBeDefined()
	})
})
