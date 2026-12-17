import { Boom } from '@hapi/boom'
import { jest } from '@jest/globals'
import P from 'pino'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { SignalDataTypeMap, SignalKeyStore } from '../../Types'

class FakeSocketClient extends AbstractSocketClient {
	sent: Uint8Array[] = []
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
	send(data: Uint8Array | string, cb?: (err?: Error) => void) {
		this.sent.push(typeof data === 'string' ? Buffer.from(data) : Uint8Array.from(data))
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

const ME_PN = '5511999999999:4@s.whatsapp.net'
const ME_PN_USER = '5511999999999'
const ME_LID = '123456789012345:4@lid'
const ME_LID_USER = '123456789012345'
const REMOTE_LID = '222222222222222@lid'
const REMOTE_LID_USER = '222222222222222'
const REMOTE_LID_MATCHING_ME_PN = `${ME_PN_USER}@lid`

const makeMemoryKeys = (): SignalKeyStore => {
	const data: Record<string, Record<string, unknown>> = {}
	return {
		get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
			const out: { [id: string]: SignalDataTypeMap[T] } = {}
			for (const id of ids) {
				const value = data[type]?.[id]
				if (value !== undefined) out[id] = value as SignalDataTypeMap[T]
			}

			return out
		},
		set: async values => {
			for (const [type, entries] of Object.entries(values)) {
				data[type] ||= {}
				for (const [id, value] of Object.entries(entries || {})) {
					if (value === null) delete data[type][id]
					else data[type][id] = value
				}
			}
		}
	}
}

const makeHarness = (
	remoteDevices: { user: string; server: string; device: number }[],
	remoteLidUser = REMOTE_LID_USER
) => {
	const creds = initAuthCreds()
	creds.me = { id: ME_PN, lid: ME_LID, name: 'Me' }
	const encryptedFor: string[] = []
	const devices = new Map<string, unknown>([
		[ME_LID_USER, [{ user: ME_LID_USER, server: 'lid', device: 0 }]],
		[remoteLidUser, remoteDevices]
	])

	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		logger: P({ level: 'silent' }),
		markOnlineOnConnect: false,
		auth: { creds, keys: makeMemoryKeys() },
		userDevicesCache: {
			get: <T>(key: string) => devices.get(key) as T | undefined,
			set: async (key: string, value: unknown) => void devices.set(key, value),
			del: async (key: string) => void devices.delete(key),
			flushAll: async () => devices.clear()
		},
		makeSignalRepository: (auth, logger, pnFromLIDUSync) => ({
			...DEFAULT_CONNECTION_CONFIG.makeSignalRepository(auth, logger, pnFromLIDUSync),
			validateSession: async () => ({ exists: true }),
			encryptMessage: async ({ jid }) => {
				encryptedFor.push(jid)
				return { type: 'msg' as const, ciphertext: new Uint8Array([1, 2, 3]) }
			}
		})
	})

	return { sock, ws: sock.ws as unknown as FakeSocketClient, encryptedFor }
}

jest.setTimeout(60_000)

describe('direct remote LID send destination guard', () => {
	it('throws 422 instead of succeeding with self-mirror-only encryption when a remote LID has no devices', async () => {
		const { sock, ws, encryptedFor } = makeHarness([])

		try {
			let thrown: unknown
			try {
				await sock.relayMessage(REMOTE_LID, { conversation: 'hello' }, {})
			} catch (err) {
				thrown = err
			}

			expect(thrown).toBeInstanceOf(Boom)
			expect((thrown as Boom).output.statusCode).toBe(422)
			expect((thrown as Boom).message).toBe('LID recipient has no encrypted destination device')
			// Only the own companion device was encrypted; no message stanza should be transmitted
			expect(encryptedFor).toEqual([`${ME_LID_USER}@lid`])
			expect(ws.sent).toHaveLength(0)
		} finally {
			await sock.end(undefined)
		}
	})

	it('still throws 422 when a remote LID shares digits with the sender PN user but differs from the sender LID', async () => {
		const { sock, ws, encryptedFor } = makeHarness([], ME_PN_USER)

		try {
			let thrown: unknown
			try {
				await sock.relayMessage(REMOTE_LID_MATCHING_ME_PN, { conversation: 'hello' }, {})
			} catch (err) {
				thrown = err
			}

			expect(thrown).toBeInstanceOf(Boom)
			expect((thrown as Boom).output.statusCode).toBe(422)
			expect((thrown as Boom).message).toBe('LID recipient has no encrypted destination device')
			expect(encryptedFor).toEqual([`${ME_LID_USER}@lid`])
			expect(ws.sent).toHaveLength(0)
		} finally {
			await sock.end(undefined)
		}
	})

	it('succeeds when the remote LID recipient has an encrypted destination device', async () => {
		const { sock, ws, encryptedFor } = makeHarness([{ user: REMOTE_LID_USER, server: 'lid', device: 0 }])

		try {
			await sock.relayMessage(REMOTE_LID, { conversation: 'hello' }, {})

			expect(encryptedFor).toContain(REMOTE_LID)
			expect(ws.sent.length).toBeGreaterThan(0)
		} finally {
			await sock.end(undefined)
		}
	})
})
