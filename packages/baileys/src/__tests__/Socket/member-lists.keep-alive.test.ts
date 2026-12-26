import { afterEach, beforeEach, expect, it, jest } from '@jest/globals'
import P from 'pino'
import { proto } from 'protococktail'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { LIDMapping, SignalDataSet } from '../../Types'
import { initAuthCreds } from '../../Utils/auth-utils'
import { nextPass } from '../../Utils/turns'
import { type BinaryNode, decodeBinaryNode, encodeBinaryNode } from '../../WABinary'
import { frameBytes, makeServer } from '../fixtures/noise-server'

/** The transport to a server that answers every query. Its answers arrive with the next pass of the event loop. */
class FakeSocketClient extends AbstractSocketClient {
	readonly server = makeServer()
	arriving: Uint8Array[] = []
	isOpen = true
	isClosed = false
	isClosing = false
	isConnecting = false
	private isLoggedIn = false

	connect() {}
	async close() {
		this.isOpen = false
		this.isClosed = true
	}

	send(data: Uint8Array | string, cb?: (err?: Error) => void) {
		cb?.()
		if (this.isLoggedIn) void this.answer(Buffer.from(data as Uint8Array))
		return true
	}

	private async answer(wire: Buffer) {
		const { tag, attrs } = await decodeBinaryNode(this.server.read(wire))
		if (tag === 'iq') this.receive({ tag, attrs: { from: 's.whatsapp.net', type: 'result', id: attrs.id! } })
	}

	receive(node: BinaryNode) {
		this.arriving.push(this.server.send(encodeBinaryNode(node)))
	}

	/** without the keys of a real handshake, which `makeServer` doesn't need */
	async logIn() {
		this.emit('open')
		await nextPass()
		this.emit('message', frameBytes(proto.HandshakeMessage.encode({ serverHello: {} }).finish()))
		for (let i = 0; i < 10; i++) await nextPass()
		this.isLoggedIn = true
	}
}

// a copy, as Bun replaces what the imported module exports
const actual = { ...(await import('../../Utils/noise-handler')) }
jest.unstable_mockModule('../../Utils/noise-handler', () => ({
	...actual,
	makeNoiseHandler: (options: Parameters<typeof actual.makeNoiseHandler>[0]) => ({
		...actual.makeNoiseHandler(options),
		processHandshake: () => new Uint8Array(),
		encrypt: (data: Uint8Array) => data
	})
}))
jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')

const members = (account: number, list: number): LIDMapping[] =>
	Array.from({ length: 128 }, (_, i) => {
		const user = 1_000_000 * (account + 1) + 1_000 * list + i
		return { pn: `${user}@s.whatsapp.net`, lid: `9${user}@lid` }
	})

const clock = { now: 0 }
beforeEach(() => {
	jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] })
	clock.now = performance.now()
	jest.spyOn(performance, 'now').mockImplementation(() => clock.now)
})

afterEach(() => {
	jest.restoreAllMocks()
	jest.useRealTimers()
})

it('member lists and received data that never stop let no connection and no query time out', async () => {
	const accounts = Array.from({ length: 10 }, (_, account) => {
		const creds = initAuthCreds()
		creds.me = { id: `1555${1_000_000 + account}:1@s.whatsapp.net`, name: 'Me' }
		const sock = makeWASocket({
			...DEFAULT_CONNECTION_CONFIG,
			keepAliveIntervalMs: 5_000,
			logger: P({ level: 'silent' }),
			fireInitQueries: false,
			markOnlineOnConnect: false,
			auth: {
				creds,
				keys: {
					get: async () => ({}),
					set: async (update: SignalDataSet) => {
						if (!update['lid-mapping']) return
						clock.now += 50
					}
				}
			}
		})
		const ws = sock.ws as unknown as FakeSocketClient
		// each stanza takes a while to handle
		ws.on('CB:presence', () => void (clock.now += 5))
		const ended: unknown[] = []
		sock.ev.on('connection.update', ({ connection, lastDisconnect }) => {
			if (connection === 'close') ended.push(lastDisconnect?.error)
		})
		return { sock, ws, ended }
	})
	for (const { ws } of accounts) await ws.logIn()

	const startedAt = clock.now
	const failed: unknown[] = []
	let answered = 0
	let lists = 0
	let learned = 0
	for (let pass = 0; clock.now - startedAt < 60_000; pass++) {
		const before = clock.now
		for (const [account, { sock, ws }] of accounts.entries()) {
			// more than fits into 50 ms, in every pass
			for (let i = 0; i < 2; i++) ws.receive({ tag: 'presence', attrs: { from: '15550000002@s.whatsapp.net' } })
			for (const data of ws.arriving.splice(0)) ws.emit('message', Buffer.from(data))
			// 100 ms of saving, which is also more than fits
			if (pass % accounts.length === account) {
				for (let i = 0; i < 2; i++) {
					void sock.learnLIDMappings(members(account, lists++), { inTurn: true }).then(
						() => learned++,
						() => {}
					)
				}
			}

			if (pass % 10 === 0) {
				sock.query({ tag: 'iq', attrs: { to: '@s.whatsapp.net', type: 'get', xmlns: 'test' } }, 5_000).then(
					() => answered++,
					err => failed.push(err)
				)
			}
		}

		clock.now += 1
		await nextPass()
		jest.advanceTimersByTime(clock.now - before)
	}

	expect(accounts.flatMap(({ ended }) => ended)).toEqual([])
	expect(failed).toEqual([])
	expect(answered).toBeGreaterThan(100)
	// lists were saved all the time, and there were always more
	expect(learned).toBeGreaterThan(200)
	expect(lists - learned).toBeGreaterThan(100)
	for (const { sock } of accounts) await sock.destroy()
	// a second of work, more on a busy machine
}, 30_000)
