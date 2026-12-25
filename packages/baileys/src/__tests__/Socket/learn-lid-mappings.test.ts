import { afterEach, describe, expect, it, jest } from '@jest/globals'
import P from 'pino'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { LIDMapping, SignalDataTypeMap, SignalKeyStore, SocketConfig } from '../../Types'
import type { SignalRepositoryWithLIDStore } from '../../Types/Signal'
import { initAuthCreds } from '../../Utils/auth-utils'
import { BufferJSON } from '../../Utils/generics'
import fixture from '../fixtures/legacy-session-rc9.json'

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
const openSession = () =>
	JSON.parse(
		JSON.stringify(fixture.alice.store.session['5511900000002.0']),
		BufferJSON.reviver
	) as SignalDataTypeMap['session']

const pn = (i: number) => `4915${1000 + i}@s.whatsapp.net`
const lid = (i: number) => `7${1000 + i}@lid`
const pair = (i: number, to = i): LIDMapping => ({ pn: pn(i), lid: lid(to) })
const pnRow = (i: number) => `4915${1000 + i}`
const lidRow = (i: number) => `7${1000 + i}`
const sessionAtLid = (i: number) => `${lidRow(i)}_1.0`

const makeStore = (contacts: number) => {
	const data: Record<string, Record<string, unknown>> = { session: {}, 'device-list': {}, 'lid-mapping': {} }
	for (let i = 0; i < contacts; i++) {
		data.session![`${pnRow(i)}.0`] = openSession()
		data['device-list']![pnRow(i)] = ['0']
	}

	const hooks: { afterGet?: (type: string) => Promise<void> } = {}
	const keys: SignalKeyStore = {
		get: async (type, ids) => {
			await new Promise(resolve => setImmediate(resolve))
			const out: { [id: string]: SignalDataTypeMap[typeof type] } = {}
			for (const id of ids) {
				const value = data[type]?.[id]
				if (value !== undefined) out[id] = value as SignalDataTypeMap[typeof type]
			}

			await hooks.afterGet?.(type)

			return out
		},
		set: async update => {
			await new Promise(resolve => setImmediate(resolve))
			for (const [type, bucket] of Object.entries(update)) {
				data[type] ||= {}
				for (const [id, value] of Object.entries(bucket)) {
					if (value === null) delete data[type]![id]
					else data[type]![id] = value
				}
			}
		}
	}
	return { data, hooks, keys }
}

describe('saving the pairs of a member list', () => {
	const sockets: Array<ReturnType<typeof makeSocket>> = []

	afterEach(async () => {
		while (sockets.length) await sockets.pop()!.destroy()
	})

	const connect = (contacts: number, config: Partial<SocketConfig> = {}, store = makeStore(contacts)) => {
		const creds = initAuthCreds()
		creds.me = { id: '5511999999999:1@s.whatsapp.net', name: 'Me' }
		const sock = makeSocket({
			...DEFAULT_CONNECTION_CONFIG,
			auth: { creds, keys: store.keys },
			logger,
			autoConnect: false,
			defaultQueryTimeoutMs: 50,
			transactionOpts: { maxCommitRetries: 1, delayBetweenTriesMs: 0 },
			...config
		})
		sockets.push(sock)
		return { sock, ...store }
	}

	const expectMoved = (data: Record<string, Record<string, unknown>>, i: number) => {
		expect(data['lid-mapping']).toMatchObject({ [pnRow(i)]: lidRow(i), [`${lidRow(i)}_reverse`]: pnRow(i) })
		expect(data.session![sessionAtLid(i)]).toBeDefined()
		expect(data.session![`${pnRow(i)}.0`]).toBeUndefined()
	}

	it('removes the old pair when another socket on the same store changes one while the list is read', async () => {
		const store = makeStore(0)
		const { data, hooks } = store
		const { sock } = connect(0, {}, store)
		const { sock: other } = connect(0, {}, store)
		let changed = false
		hooks.afterGet = async type => {
			// the new pairs are found, now it is looked up who has a session
			if (type !== 'session' || changed) return
			changed = true
			await other.signalRepository.lidMapping.storeLIDPNMappings([pair(0, 9)])
		}

		await sock.learnLIDMappings([pair(0), pair(1)])
		expect(changed).toBe(true)
		expect(data['lid-mapping']).toEqual({
			[pnRow(0)]: lidRow(0),
			[`${lidRow(0)}_reverse`]: pnRow(0),
			[pnRow(1)]: lidRow(1),
			[`${lidRow(1)}_reverse`]: pnRow(1)
		})
	})

	it('moves the sessions of the contacts that have one', async () => {
		const { sock, data } = connect(3)
		await sock.learnLIDMappings(Array.from({ length: 6 }, (_, i) => pair(i)))
		for (let i = 0; i < 3; i++) expectMoved(data, i)
		expect(Object.keys(data['lid-mapping']!)).toHaveLength(12)
	})

	it('keeps the last pair when a list has several for one contact', async () => {
		const { sock, data } = connect(4)
		await sock.learnLIDMappings([pair(0, 10), pair(1, 11), pair(2, 11), pair(0, 12), pair(3)])

		expect(data['lid-mapping']).toEqual({
			[pnRow(0)]: lidRow(12),
			[`${lidRow(12)}_reverse`]: pnRow(0),
			[pnRow(2)]: lidRow(11),
			[`${lidRow(11)}_reverse`]: pnRow(2),
			[pnRow(3)]: lidRow(3),
			[`${lidRow(3)}_reverse`]: pnRow(3)
		})
		expect(data.session![sessionAtLid(3)]).toBeDefined()
	})

	it('tells about a pair only once pair and session are saved', async () => {
		const { sock, data } = connect(40)
		const early: LIDMapping[] = []
		let told = 0
		sock.ev.on('lid-mapping.update', mapping => {
			told++
			const user = mapping.pn.split('@')[0]!
			if (data['lid-mapping']![user] !== mapping.lid.split('@')[0] || data.session![`${user}.0`]) early.push(mapping)
		})
		await sock.learnLIDMappings(Array.from({ length: 60 }, (_, i) => pair(i)))
		expect(told).toBe(60)
		expect(early).toEqual([])
	})

	it.each(['migrateSession', 'storeLIDPNMappings'] as const)("calls an app's own %s for each contact", async name => {
		const moved: string[] = []
		const saved: LIDMapping[] = []
		const { sock, data } = connect(3, {
			makeSignalRepository: (...args): SignalRepositoryWithLIDStore => {
				const repository = DEFAULT_CONNECTION_CONFIG.makeSignalRepository(...args)
				if (name === 'storeLIDPNMappings') {
					const { lidMapping } = repository
					const save = lidMapping.storeLIDPNMappings.bind(lidMapping)
					lidMapping.storeLIDPNMappings = async (pairs, options) => {
						if (pairs.length === 1) saved.push(...pairs)
						return save(pairs, options)
					}

					return repository
				}

				return {
					...repository,
					migrateSession: async (from, to) => {
						moved.push(from)
						return repository.migrateSession(from, to)
					}
				}
			}
		})
		await sock.learnLIDMappings([pair(0), pair(1), pair(2)])
		if (name === 'migrateSession') expect(moved).toEqual([pn(0), pn(1), pn(2)])
		else expect(saved).toEqual([pair(0), pair(1), pair(2)])
		for (let i = 0; i < 3; i++) expectMoved(data, i)
	})
})
