import { afterEach, describe, expect, it, jest } from '@jest/globals'
import P from 'pino'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { LIDMapping, SignalDataSet, SignalDataTypeMap, SignalKeyStore } from '../../Types'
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

const makeMemoryKeys = () => {
	const data: Record<string, Record<string, unknown>> = {}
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
		}
	}
	return { keys, data }
}

describe('lid-mapping.update socket event (#2263)', () => {
	const sockets: Array<ReturnType<typeof makeSocket>> = []

	afterEach(async () => {
		while (sockets.length) {
			await sockets.pop()!.destroy()
		}
	})

	const makeTestSocket = () => {
		const { keys, data } = makeMemoryKeys()
		const creds = initAuthCreds()
		creds.me = { id: '5511999999999:1@s.whatsapp.net', name: 'Me' }
		const sock = makeSocket({
			...DEFAULT_CONNECTION_CONFIG,
			auth: { creds, keys },
			logger,
			autoConnect: false,
			defaultQueryTimeoutMs: 50
		})
		sockets.push(sock)
		return { sock, data }
	}

	it('emits lid-mapping.update once when a new mapping is stored via storeLIDPNMappings', async () => {
		const { sock } = makeTestSocket()
		const received: LIDMapping[] = []
		sock.ev.on('lid-mapping.update', mapping => received.push(mapping))

		await sock.signalRepository.lidMapping.storeLIDPNMappings([
			{ lid: '100001:5@lid', pn: '5511888888888:2@s.whatsapp.net' }
		])
		// Storing the exact same pair again must not emit again
		await sock.signalRepository.lidMapping.storeLIDPNMappings([
			{ lid: '100001@lid', pn: '5511888888888@s.whatsapp.net' }
		])
		await new Promise(resolve => setTimeout(resolve, 20))

		expect(received).toEqual([{ lid: '100001@lid', pn: '5511888888888@s.whatsapp.net' }])
	})

	it('emits again when an existing PN is remapped to a new LID', async () => {
		const { sock } = makeTestSocket()
		const received: LIDMapping[] = []
		sock.ev.on('lid-mapping.update', mapping => received.push(mapping))

		await sock.signalRepository.lidMapping.storeLIDPNMappings([
			{ lid: '100001@lid', pn: '5511888888888@s.whatsapp.net' }
		])
		await sock.signalRepository.lidMapping.storeLIDPNMappings([
			{ lid: '100002@lid', pn: '5511888888888@s.whatsapp.net' }
		])

		expect(received).toEqual([
			{ lid: '100001@lid', pn: '5511888888888@s.whatsapp.net' },
			{ lid: '100002@lid', pn: '5511888888888@s.whatsapp.net' }
		])
	})

	it('saves another pair a listener emits while handling one', async () => {
		const { sock, data } = makeTestSocket()
		sock.ev.on('lid-mapping.update', ({ lid }) => {
			if (lid === '100001@lid') {
				sock.ev.emit('lid-mapping.update', { lid: '100002@lid', pn: '5511777777777@s.whatsapp.net' })
			}
		})

		await sock.signalRepository.lidMapping.storeLIDPNMappings([
			{ lid: '100001@lid', pn: '5511888888888@s.whatsapp.net' }
		])
		await new Promise(resolve => setTimeout(resolve, 30))
		expect(data['lid-mapping']).toMatchObject({ '5511888888888': '100001', '5511777777777': '100002' })
	})

	it('saves a pair again when an app emits the event object it received earlier', async () => {
		const { sock, data } = makeTestSocket()
		const received: LIDMapping[] = []
		sock.ev.on('lid-mapping.update', mapping => received.push(mapping))

		const { lidMapping } = sock.signalRepository
		await lidMapping.storeLIDPNMappings([{ lid: '100001@lid', pn: '5511888888888@s.whatsapp.net' }])
		await lidMapping.storeLIDPNMappings([{ lid: '100002@lid', pn: '5511888888888@s.whatsapp.net' }])
		sock.ev.emit('lid-mapping.update', received[0]!)
		await new Promise(resolve => setTimeout(resolve, 30))
		expect(data['lid-mapping']).toMatchObject({ '5511888888888': '100001' })
	})

	it('saves the pair even when a listener throws', async () => {
		const { sock, data } = makeTestSocket()
		sock.ev.on('lid-mapping.update', () => {
			throw new Error('listener failed')
		})

		await sock.signalRepository.lidMapping.storeLIDPNMappings([
			{ lid: '100001@lid', pn: '5511888888888@s.whatsapp.net' }
		])
		expect(data['lid-mapping']).toMatchObject({ '5511888888888': '100001' })
	})

	it('does not loop or double-emit when lid-mapping.update is emitted externally (e.g. contactAction)', async () => {
		const { sock, data } = makeTestSocket()
		const received: LIDMapping[] = []
		sock.ev.on('lid-mapping.update', mapping => received.push(mapping))

		sock.ev.emit('lid-mapping.update', { lid: '200001@lid', pn: '5511777777777@s.whatsapp.net' })
		await new Promise(resolve => setTimeout(resolve, 30))

		expect(received).toEqual([{ lid: '200001@lid', pn: '5511777777777@s.whatsapp.net' }])
		expect(data['lid-mapping']).toEqual({ '5511777777777': '200001', '200001_reverse': '5511777777777' })
	})

	it('skips emitting when storeLIDPNMappings is called with emit: false (bulk history sync)', async () => {
		const { sock, data } = makeTestSocket()
		const received: LIDMapping[] = []
		sock.ev.on('lid-mapping.update', mapping => received.push(mapping))

		await sock.signalRepository.lidMapping.storeLIDPNMappings(
			[{ lid: '300001@lid', pn: '5511666666666@s.whatsapp.net' }],
			{ emit: false }
		)

		expect(received).toEqual([])
		expect(data['lid-mapping']).toEqual({ '5511666666666': '300001', '300001_reverse': '5511666666666' })
	})
})
