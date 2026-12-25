import { jest } from '@jest/globals'
import P from 'pino'
import { AbstractSocketClient } from '../../Socket/Client/types'

class FakeSocketClient extends AbstractSocketClient {
	open = true
	/** how long closing takes */
	closeDelay = 0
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
	async close() {
		if (this.closeDelay) await sleep(this.closeDelay)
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
const { makeSession } = await import('../TestUtils/session')

const CHAT = '120363000000000002@newsletter'
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

const setup = async (emitOwnEvents = true, reusable = false) => {
	const { state, clear } = await makeSession()
	state.creds.me = { id: '15550000001:1@s.whatsapp.net', lid: '9990001:1@lid', name: 'Test' }
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		auth: state,
		logger: P({ level: 'silent' }),
		markOnlineOnConnect: false,
		fireInitQueries: false,
		emitOwnEvents,
		...(reusable ? { autoConnect: false, reconnect: false } : {})
	})
	if (reusable) sock.connect().catch(() => {})
	const seen: string[] = []
	sock.ev.on('messages.upsert', ({ messages, type }) => seen.push(...messages.map(({ key }) => `${type} ${key.id}`)))
	sock.ev.on('connection.update', ({ connection }) => {
		if (connection === 'close') seen.push('close')
	})
	await sleep(20)
	let finish!: () => void
	const finished = new Promise<void>(resolve => (finish = resolve))
	return {
		sock,
		seen,
		finish,
		/** keeps the chat busy until `finish()`, as a received message that is being decrypted does */
		keepBusy: () => void sock.messageMutex.mutex(CHAT, () => finished),
		teardown: async () => {
			finish()
			await sock.end(undefined)
			await clear()
		}
	}
}

describe('the event of a message this socket sent', () => {
	it('comes before the close when the chat is busy and the socket ends', async () => {
		const { sock, seen, keepBusy, finish, teardown } = await setup()
		try {
			keepBusy()
			await sock.sendMessage(CHAT, { text: 'one' }, { messageId: 'ONE' })
			await sock.sendMessage(CHAT, { text: 'two' }, { messageId: 'TWO' })
			await sleep(20)
			expect(seen).toEqual([])

			await sock.end(undefined)
			finish()
			await sleep(150)
			expect(seen).toEqual(['append ONE', 'append TWO', 'close'])
		} finally {
			await teardown()
		}
	})

	it.each([
		['by itself', false],
		['with autoConnect: false', true]
	])(
		'comes before the close when the chat is busy and destroy() is called on a socket that connects %s',
		async (_, reusable) => {
			const { sock, seen, keepBusy, finish, teardown } = await setup(true, reusable)
			try {
				keepBusy()
				await sock.sendMessage(CHAT, { text: 'one' }, { messageId: 'ONE' })
				await sock.sendMessage(CHAT, { text: 'two' }, { messageId: 'TWO' })
				await sock.destroy()
				finish()
				await sleep(150)
				expect(seen).toEqual(['append ONE', 'append TWO', 'close'])
			} finally {
				await teardown()
			}
		}
	)

	it('is not lost when destroy() follows a disconnect', async () => {
		const { sock, seen, keepBusy, finish, teardown } = await setup(true, true)
		try {
			keepBusy()
			await sock.sendMessage(CHAT, { text: 'one' }, { messageId: 'ONE' })
			await sock.disconnect()
			expect(seen).toEqual(['close'])
			await sock.destroy()
			finish()
			await sleep(150)
			expect(seen).toEqual(['close', 'append ONE'])
		} finally {
			await teardown()
		}
	})

	describe.each([['end'], ['destroy']] as const)('with other events held back when %s() is called', method => {
		const received = (id: string) => ({ key: { remoteJid: '9990002@lid', id, fromMe: false }, message: {} })
		const run = async (listener: (ids: string[], sock: Awaited<ReturnType<typeof setup>>['sock']) => void) => {
			const { sock, seen, keepBusy, teardown } = await setup()
			try {
				const order: string[] = []
				sock.ev.on('creds.update', () => order.push('creds'))
				sock.ev.on('messages.upsert', ({ messages, type }) => {
					order.push(...messages.map(({ key }) => `${type} ${key.id}`))
					listener(
						messages.map(({ key }) => key.id!),
						sock
					)
				})
				sock.ev.on('connection.update', ({ connection }) => {
					if (connection === 'close') order.push('close')
				})
				keepBusy()
				await sock.sendMessage(CHAT, { text: 'one' }, { messageId: 'ONE' })
				await sock.sendMessage(CHAT, { text: 'two' }, { messageId: 'TWO' })
				sock.ev.buffer()
				sock.ev.emit('messages.upsert', { messages: [received('RECEIVED')], type: 'notify' })
				sock.ev.emit('creds.update', { accountSyncCounter: 1 })
				// longer than the 100 ms after which the event buffer flushes by itself
				;(sock.ws as unknown as FakeSocketClient).closeDelay = 150
				expect(seen).toEqual([])
				await sock[method](undefined)
				await sleep(150)
				return order
			} finally {
				await teardown()
			}
		}

		const expected = ['creds', 'notify RECEIVED', 'append ONE', 'append TWO', 'close']

		it('comes after them and before the close', async () => {
			expect(await run(() => {})).toEqual(expected)
		})

		it('comes once when a listener throws', async () => {
			const order = await run(() => {
				throw new Error('listener failed')
			})
			expect(order.filter(entry => entry !== 'creds')).toEqual(expected.slice(1))
		})

		it('comes once when a listener flushes', async () => {
			expect(await run((_, sock) => void sock.ev.flush())).toEqual(expected)
		})

		it('does not swallow what a listener emits', async () => {
			const order = await run((ids, sock) => {
				if (ids[0] === 'ONE') {
					sock.ev.buffer()
					sock.ev.emit('messages.upsert', { messages: [received('NESTED')], type: 'notify' })
				}
			})
			expect([...order].sort()).toEqual([...expected, 'notify NESTED'].sort())
			expect(order.at(-1)).toBe('close')
		})
	})

	it('comes once when the chat is free before the socket ends', async () => {
		const { sock, seen, keepBusy, finish, teardown } = await setup()
		try {
			keepBusy()
			await sock.sendMessage(CHAT, { text: 'one' }, { messageId: 'ONE' })
			finish()
			await sleep(20)
			await sock.end(undefined)
			await sleep(150)
			expect(seen).toEqual(['append ONE', 'close'])
		} finally {
			await teardown()
		}
	})

	it('stays off with emitOwnEvents: false', async () => {
		const { sock, seen, keepBusy, teardown } = await setup(false)
		try {
			keepBusy()
			await sock.sendMessage(CHAT, { text: 'one' }, { messageId: 'ONE' })
			await sock.end(undefined)
			expect(seen).toEqual(['close'])
		} finally {
			await teardown()
		}
	})
})
