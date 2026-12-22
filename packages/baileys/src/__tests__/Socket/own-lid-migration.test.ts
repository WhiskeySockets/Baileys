import { afterEach, describe, expect, it, jest } from '@jest/globals'
import P from 'pino'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { SignalDataSet, SignalDataTypeMap, SignalKeyStore } from '../../Types'
import { initAuthCreds } from '../../Utils/auth-utils'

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
	async close() {}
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
const { makeSocket } = await import('../../Socket/socket')

const logger = P({ level: 'silent' })
const b64 = (fill: number, size = 33) => Buffer.alloc(size, fill).toString('base64')

const openLegacySession = (registrationId: number, baseKeyFill: number) => ({
	_sessions: {
		[b64(baseKeyFill)]: {
			registrationId,
			currentRatchet: {
				ephemeralKeyPair: { pubKey: b64(1), privKey: b64(2, 32) },
				lastRemoteEphemeralKey: b64(3),
				previousCounter: 0,
				rootKey: b64(4, 32)
			},
			indexInfo: {
				baseKey: b64(baseKeyFill),
				baseKeyType: 2,
				closed: -1,
				used: 1700000000000,
				created: 1699999999000,
				remoteIdentityKey: b64(5)
			},
			_chains: {}
		}
	},
	version: 'v1'
})

const makeStore = (seed: Record<string, Record<string, unknown>>, withListIds = true) => {
	const data: Record<string, Record<string, unknown>> = JSON.parse(JSON.stringify(seed))
	const keys: SignalKeyStore = {
		get: async (type, ids) => {
			const bucket = data[type] || {}
			const out: { [id: string]: SignalDataTypeMap[typeof type] } = {}
			for (const id of ids) {
				const value = bucket[id]
				if (value !== undefined && value !== null) {
					out[id] = value as SignalDataTypeMap[typeof type]
				}
			}

			return out
		},
		set: async (update: SignalDataSet) => {
			for (const type of Object.keys(update)) {
				data[type] ||= {}
				const bucket = update[type as keyof SignalDataSet]!
				for (const id of Object.keys(bucket)) {
					const value = (bucket as Record<string, unknown>)[id]
					if (value === null) {
						delete data[type]![id]
					} else {
						data[type]![id] = value
					}
				}
			}
		},
		...(withListIds
			? {
					async *listIds(type: keyof SignalDataTypeMap) {
						for (const id of Object.keys(data[type] || {})) {
							yield id
						}
					}
				}
			: {})
	}
	return { keys, data }
}

const waitFor = async (predicate: () => boolean, timeoutMs = 1000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) return
		await new Promise(resolve => setTimeout(resolve, 10))
	}
}

describe('own LID session migration on CB:success (#2378)', () => {
	const MY_USER = '5511999999999'
	const MY_PN = `${MY_USER}:31@s.whatsapp.net`
	const MY_LID_USER = '123456789012345'
	const MY_LID = `${MY_LID_USER}:31@lid`

	const sockets: Array<ReturnType<typeof makeSocket>> = []

	afterEach(async () => {
		while (sockets.length) {
			await sockets.pop()!.destroy()
		}
	})

	const startAndSucceed = async (seed: Record<string, Record<string, unknown>>, withListIds = true) => {
		const { keys, data } = makeStore(seed, withListIds)
		const creds = initAuthCreds()
		creds.me = { id: MY_PN, name: 'Me' }

		const sock = makeSocket({
			...DEFAULT_CONNECTION_CONFIG,
			auth: { creds, keys },
			logger,
			autoConnect: true,
			defaultQueryTimeoutMs: 50
		})
		sockets.push(sock)

		const ws = sock.ws as unknown as FakeSocketClient
		ws.emit('CB:success', { tag: 'success', attrs: { lid: MY_LID } })

		// wait for CB:success async login handler + process.nextTick migration
		await waitFor(() => !!data['session']?.[`${MY_LID_USER}_1.31`], 1500)
		// settle any remaining async work
		await new Promise(resolve => setTimeout(resolve, 50))
		return { data, sock }
	}

	it('migrates both primary phone (device 0) and companion (device 31) when no device-list exists', async () => {
		const { data } = await startAndSucceed({
			session: {
				[`${MY_USER}.0`]: openLegacySession(100, 10),
				[`${MY_USER}.31`]: openLegacySession(200, 20)
			}
		})

		expect(data['session']?.[`${MY_LID_USER}_1.0`]).toBeDefined()
		expect(data['session']?.[`${MY_LID_USER}_1.31`]).toBeDefined()
		expect(data['session']?.[`${MY_USER}.0`]).toBeUndefined()
		expect(data['session']?.[`${MY_USER}.31`]).toBeUndefined()
	})

	it('migrates primary phone (device 0) and companion (device 31) even when store lacks listIds', async () => {
		const { data } = await startAndSucceed(
			{
				session: {
					[`${MY_USER}.0`]: openLegacySession(100, 10),
					[`${MY_USER}.31`]: openLegacySession(200, 20)
				}
			},
			false
		)

		expect(data['session']?.[`${MY_LID_USER}_1.0`]).toBeDefined()
		expect(data['session']?.[`${MY_LID_USER}_1.31`]).toBeDefined()
		expect(data['session']?.[`${MY_USER}.0`]).toBeUndefined()
		expect(data['session']?.[`${MY_USER}.31`]).toBeUndefined()
	})

	it.each([{ withListIds: true }, { withListIds: false }])(
		'migrates the phone when an older version left only our own device in the list (listIds=$withListIds)',
		async ({ withListIds }) => {
			const { data } = await startAndSucceed(
				{
					'device-list': { [MY_USER]: ['31'] },
					session: {
						[`${MY_USER}.0`]: openLegacySession(100, 10),
						[`${MY_USER}.12`]: openLegacySession(150, 15),
						[`${MY_USER}.31`]: openLegacySession(200, 20)
					}
				},
				withListIds
			)

			expect(data['session']?.[`${MY_LID_USER}_1.0`]).toBeDefined()
			expect(data['session']?.[`${MY_LID_USER}_1.31`]).toBeDefined()
			// a store that can't list its ids gives no way to find the other devices
			expect(!!data['session']?.[`${MY_LID_USER}_1.12`]).toBe(withListIds)
		}
	)

	it('preserves an existing full device-list on reconnect and migrates all stored devices', async () => {
		const { data } = await startAndSucceed({
			'device-list': {
				[MY_USER]: ['0', '12', '31']
			},
			session: {
				[`${MY_USER}.0`]: openLegacySession(100, 10),
				[`${MY_USER}.12`]: openLegacySession(150, 15),
				[`${MY_USER}.31`]: openLegacySession(200, 20)
			}
		})

		expect(data['device-list']?.[MY_USER]).toEqual(['0', '12', '31'])
		expect(data['session']?.[`${MY_LID_USER}_1.0`]).toBeDefined()
		expect(data['session']?.[`${MY_LID_USER}_1.12`]).toBeDefined()
		expect(data['session']?.[`${MY_LID_USER}_1.31`]).toBeDefined()
		expect(data['session']?.[`${MY_USER}.0`]).toBeUndefined()
		expect(data['session']?.[`${MY_USER}.12`]).toBeUndefined()
		expect(data['session']?.[`${MY_USER}.31`]).toBeUndefined()
	})
})
