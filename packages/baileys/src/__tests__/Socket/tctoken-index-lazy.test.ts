import { jest } from '@jest/globals'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { SignalDataSet, SignalKeyStore } from '../../Types'
import { TC_TOKEN_INDEX_KEY } from '../../Utils/tc-token-utils'

class FakeSocketClient extends AbstractSocketClient {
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
	connect() {
		this.open = true
	}
	close() {
		this.open = false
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

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { initAuthCreds } = await import('../../Utils')

describe('lazy tctoken index loading', () => {
	it('does not read tctoken __index on socket creation and reads it once on online prune', async () => {
		const creds = initAuthCreds()
		creds.me = { id: '1234567890:1@s.whatsapp.net', name: 'Test User' }

		const expiredJid = '1111111111@lid'
		const validJid = '2222222222@lid'
		const nowSec = Math.floor(Date.now() / 1000)

		const store = new Map<string, unknown>([
			[TC_TOKEN_INDEX_KEY, { token: Buffer.from(JSON.stringify([expiredJid, validJid])) }],
			[expiredJid, { token: Buffer.from([1, 2, 3]), timestamp: String(nowSec - 60 * 60 * 24 * 200) }],
			[validJid, { token: Buffer.from([4, 5, 6]), timestamp: String(nowSec - 60) }]
		])

		let indexReads = 0
		const keys = {
			get: async (type: string, ids: string[]) => {
				if (type === 'tctoken' && ids.includes(TC_TOKEN_INDEX_KEY)) {
					indexReads++
				}

				if (type !== 'tctoken') return {}
				return Object.fromEntries(ids.flatMap(id => (store.has(id) ? [[id, store.get(id)]] : [])))
			},
			set: async (data: SignalDataSet) => {
				for (const [id, val] of Object.entries(data.tctoken ?? {})) {
					if (val) store.set(id, val)
					else store.delete(id)
				}
			}
		} as unknown as SignalKeyStore

		const sock = makeWASocket({
			...DEFAULT_CONNECTION_CONFIG,
			auth: { creds, keys },
			autoConnect: false
		})

		try {
			await new Promise(r => setImmediate(r))
			expect(indexReads).toBe(0)

			sock.ev.emit('connection.update', { isOnline: true })
			for (let i = 0; i < 10 && store.has(expiredJid); i++) {
				await new Promise(r => setTimeout(r, 10))
			}

			expect(indexReads).toBe(1)
			expect(store.has(expiredJid)).toBe(false)
			expect(store.has(validJid)).toBe(true)
			const updatedIndex = JSON.parse(
				Buffer.from((store.get(TC_TOKEN_INDEX_KEY) as { token: Buffer }).token).toString()
			)
			expect(updatedIndex).toEqual([validJid])
		} finally {
			await sock.destroy()
		}
	})
})
