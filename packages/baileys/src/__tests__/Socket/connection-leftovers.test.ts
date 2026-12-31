import { jest } from '@jest/globals'
import { AbstractSocketClient } from '../../Socket/Client/types'
import { type BinaryNode, decodeBinaryNode, S_WHATSAPP_NET } from '../../WABinary'

class FakeSocketClient extends AbstractSocketClient {
	state: 'none' | 'connecting' | 'open' | 'closed' = 'none'
	connectCalls = 0
	closeCalls = 0
	onSentNode?: (node: BinaryNode, cb?: (err?: Error) => void) => boolean

	get isOpen() {
		return this.state === 'open'
	}
	get isClosed() {
		return this.state === 'none' || this.state === 'closed'
	}
	get isClosing() {
		return false
	}
	get isConnecting() {
		return this.state === 'connecting'
	}
	connect() {
		this.connectCalls++
		this.state = 'connecting'
	}
	async close() {
		this.closeCalls++
		if (this.state === 'closed' || this.state === 'none') return
		this.state = 'closed'
		this.emit('close')
	}
	send(data: Uint8Array | string, cb?: (err?: Error) => void) {
		if (typeof data !== 'string') {
			void decodeBinaryNode(Buffer.from(data))
				.then(node => {
					if (this.onSentNode?.(node, cb)) return
					cb?.()
				})
				.catch(() => cb?.())
			return true
		}

		cb?.()
		return true
	}
}

jest.unstable_mockModule('../../Utils/noise-handler', () => ({
	verifyNoiseCertificateChain: () => {},
	makeNoiseHandler: () => ({
		encodeFrame: (data: Uint8Array) => data,
		encrypt: (data: Uint8Array) => data,
		processHandshake: () => new Uint8Array(),
		finishInit: async () => {},
		decodeFrame: async () => {}
	})
}))

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeSocket } = await import('../../Socket/socket')
const { makeSession } = await import('../TestUtils/session')

const raceTimeout = <T>(p: Promise<T>, ms = 400) =>
	Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`stalled past ${ms}ms`)), ms))])

const answerLoginQueries = (ws: FakeSocketClient) => {
	ws.onSentNode = (node, cb) => {
		cb?.()
		if (node.tag === 'iq' && node.attrs.id) {
			const firstTag = Array.isArray(node.content) ? node.content[0]?.tag : undefined
			if (firstTag === 'count') {
				setImmediate(() =>
					ws.emit(`TAG:${node.attrs.id}`, {
						tag: 'iq',
						attrs: { id: node.attrs.id, type: 'result', from: S_WHATSAPP_NET },
						content: [{ tag: 'count', attrs: { value: '812' } }]
					})
				)
			} else if (node.attrs.xmlns === 'passive') {
				setImmediate(() =>
					ws.emit(`TAG:${node.attrs.id}`, {
						tag: 'iq',
						attrs: { id: node.attrs.id, type: 'result', from: S_WHATSAPP_NET }
					})
				)
			} else if (firstTag === 'digest') {
				setImmediate(() =>
					ws.emit(`TAG:${node.attrs.id}`, {
						tag: 'iq',
						attrs: { id: node.attrs.id, type: 'result', from: S_WHATSAPP_NET },
						content: [{ tag: 'digest', attrs: {} }]
					})
				)
			}
		}

		return true
	}
}

describe('connection leftovers across close and reconnect', () => {
	it('does not open a transport connection when disconnect() cancels a connect() waiting on close', async () => {
		const { state, clear } = await makeSession()
		state.creds.me = { id: '15550000201:1@s.whatsapp.net', name: 'Test' }
		const sock = makeSocket({ ...DEFAULT_CONNECTION_CONFIG, auth: state, autoConnect: false, reconnect: false })
		const ws = sock.ws as unknown as FakeSocketClient
		let releaseClose!: () => void
		const holdClose = new Promise<void>(resolve => (releaseClose = resolve))
		let handlerStarted!: () => void
		const started = new Promise<void>(resolve => (handlerStarted = resolve))

		sock.registerConnectionEndHandler(async () => {
			handlerStarted()
			await holdClose
		})

		try {
			sock.connect().catch(() => {})
			ws.state = 'open'
			const connectsBefore = ws.connectCalls

			const d1 = sock.disconnect()
			await raceTimeout(started)
			expect(sock.getStatus()).toBe('closing')

			const c2 = sock.connect()
			const c2Result = c2.then(
				() => 'resolved',
				() => 'rejected'
			)
			const d2 = sock.disconnect()

			releaseClose()
			await raceTimeout(Promise.all([d1, d2]))
			await new Promise(resolve => setTimeout(resolve, 20))

			expect(ws.connectCalls).toBe(connectsBefore)
			expect(sock.getStatus()).toBe('closed')
			expect(await raceTimeout(c2Result)).toBe('rejected')
		} finally {
			await sock.destroy()
			await clear()
		}
	})

	it('skips post-login own-LID mapping and migration when the socket is destroyed as connect() resolves', async () => {
		const { state, clear } = await makeSession()
		state.creds.me = { id: '15550000202:1@s.whatsapp.net', name: 'Test' }
		const storeLIDPNMappings = jest.fn(async () => {})
		const migrateSession = jest.fn(async () => ({ migrated: 0, skipped: 0, total: 0 }))

		const sock = makeSocket({
			...DEFAULT_CONNECTION_CONFIG,
			auth: state,
			autoConnect: false,
			reconnect: false,
			makeSignalRepository: (...args) => {
				const repo = DEFAULT_CONNECTION_CONFIG.makeSignalRepository(...args)
				jest.spyOn(repo.lidMapping, 'storeLIDPNMappings').mockImplementation(storeLIDPNMappings)
				jest.spyOn(repo, 'migrateSession').mockImplementation(migrateSession)
				return repo
			}
		})
		const ws = sock.ws as unknown as FakeSocketClient
		answerLoginQueries(ws)

		try {
			const c = sock.connect().then(() => sock.destroy())
			await new Promise(resolve => setImmediate(resolve))
			ws.state = 'open'
			ws.emit('CB:success', { tag: 'success', attrs: { lid: '999000202:1@lid' } })

			await raceTimeout(c)
			await new Promise(resolve => setTimeout(resolve, 35))
			expect(sock.getStatus()).toBe('destroyed')
			expect(storeLIDPNMappings).not.toHaveBeenCalled()
			expect(migrateSession).not.toHaveBeenCalled()
		} finally {
			await sock.destroy()
			await clear()
		}
	})

	it('does not emit QR codes or arm QR timers from a previous connection after reconnect', async () => {
		const { state, clear } = await makeSession()
		const sock = makeSocket({
			...DEFAULT_CONNECTION_CONFIG,
			auth: state,
			autoConnect: false,
			reconnect: false,
			qrTimeout: 30
		})
		const ws = sock.ws as unknown as FakeSocketClient
		const qrs: string[] = []
		sock.ev.on('connection.update', ({ qr }) => {
			if (qr) qrs.push(qr)
		})

		let finishOldIq!: () => void
		ws.onSentNode = (node, cb) => {
			if (node.tag === 'iq' && node.attrs.id === 'pair-iq-1') {
				finishOldIq = () => cb?.()
				return true
			}

			cb?.()
			return true
		}

		try {
			sock.connect().catch(() => {})
			ws.state = 'open'

			ws.emit('CB:iq,type:set,pair-device', {
				tag: 'iq',
				attrs: { id: 'pair-iq-1', type: 'set', from: S_WHATSAPP_NET },
				content: [
					{
						tag: 'pair-device',
						attrs: {},
						content: [{ tag: 'ref', attrs: {}, content: Buffer.from('stale-ref-from-conn-1') }]
					}
				]
			})
			await new Promise(resolve => setTimeout(resolve, 15))
			expect(finishOldIq).toBeDefined()

			await raceTimeout(sock.disconnect())
			sock.connect().catch(() => {})
			ws.state = 'open'

			finishOldIq()
			await new Promise(resolve => setTimeout(resolve, 25))

			expect(qrs).toEqual([])
		} finally {
			await sock.destroy()
			await clear()
		}
	})
})
