import { jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import P from 'pino'
import type { WAMessageUpdate } from '../../Types'
import { WAMessageStatus } from '../../Types'
import { ACCOUNT_RESTRICTED_TEXT } from '../../Utils'
import { type BinaryNode, S_WHATSAPP_NET } from '../../WABinary'

const me = '11111:1@s.whatsapp.net'
const sendNode = jest.fn<(node: BinaryNode) => Promise<void>>()
const query = jest.fn<(node: BinaryNode) => Promise<BinaryNode>>()
const fetchAccountReachoutTimelock = jest.fn<() => Promise<unknown>>()
const registerSocketEndHandler = jest.fn<(handler: () => void) => void>()
const registerConnectionEndHandler = jest.fn<(handler: () => void) => void>()

const ev = Object.assign(new EventEmitter(), {
	createBufferedFunction: <T>(fn: T) => fn,
	buffer: () => {},
	flush: () => {}
})

jest.unstable_mockModule('../../Socket/newsletter', () => ({
	makeNewsletterSocket: () => ({
		authState: {
			creds: { me: { id: me } },
			keys: { get: async () => ({}), set: async () => {} }
		},
		groupMetadata: async () => ({ addressingMode: 'pn', participants: [] }),
		signalRepository: {
			lidMapping: {
				getLIDForPN: async () => null,
				getPNForLID: async () => null
			},
			validateSession: async () => ({ exists: true }),
			encryptMessage: async ({ data }: { data: Uint8Array }) => ({ type: 'msg', ciphertext: data }),
			encryptGroupMessage: async ({ data }: { data: Uint8Array }) => ({ ciphertext: data })
		},
		serverProps: {
			privacyTokenOn1to1: true,
			profilePicPrivacyToken: false,
			lidTrustedTokenIssueToLid: false
		},
		ev,
		ws: new EventEmitter(),
		registerSocketEndHandler,
		registerConnectionEndHandler,
		sendNode,
		query,
		fetchAccountReachoutTimelock,
		upsertMessage: jest.fn(async () => {}),
		messageMutex: { mutex: <T>(_key: string, fn: () => Promise<T>) => fn() },
		notificationMutex: { mutex: <T>(fn: () => Promise<T>) => fn() },
		receiptMutex: { mutex: <T>(_key: string, fn: () => Promise<T>) => fn() },
		messageSecretStore: {
			remember: jest.fn(),
			rememberMessages: jest.fn(),
			get: async () => undefined,
			forget: async () => {}
		},
		onUnexpectedError: (err: Error) => console.error('UNEXPECTED', err)
	})
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeMessagesRecvSocket } = await import('../../Socket/messages-recv')

const flushMicrotasks = async () => {
	for (let i = 0; i < 6; i++) {
		await Promise.resolve()
	}
}

const make463Ack = (id: string, from: string): BinaryNode => ({
	tag: 'ack',
	attrs: {
		id,
		from,
		class: 'message',
		error: '463'
	}
})

describe('message ack error 463 handling', () => {
	let sock: ReturnType<typeof makeMessagesRecvSocket>
	let updates: WAMessageUpdate[]

	beforeEach(() => {
		jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
		sendNode.mockResolvedValue(undefined)
		query.mockResolvedValue({
			tag: 'iq',
			attrs: { type: 'result', from: S_WHATSAPP_NET },
			content: []
		})
		fetchAccountReachoutTimelock.mockResolvedValue({
			isActive: true,
			enforcementType: 'DEFAULT'
		})
		updates = []
		ev.on('messages.update', items => updates.push(...items))
		sock = makeMessagesRecvSocket({
			...DEFAULT_CONNECTION_CONFIG,
			emitOwnEvents: false,
			logger: P({ level: 'silent' })
		})
	})

	afterEach(() => {
		ev.removeAllListeners()
		for (const [cleanup] of registerSocketEndHandler.mock.calls) cleanup()
		jest.resetAllMocks()
		jest.useRealTimers()
	})

	it('refreshes reachout timelock and keeps token recovery and error event without resending', async () => {
		sock.ws.emit('CB:ack,class:message', make463Ack('MSG_1', '22222@s.whatsapp.net'))
		await flushMicrotasks()

		expect(fetchAccountReachoutTimelock).toHaveBeenCalledTimes(1)
		expect(query).toHaveBeenCalledTimes(1)
		expect(query.mock.calls[0]![0].attrs.xmlns).toBe('privacy')
		expect(sendNode).not.toHaveBeenCalled()
		expect(updates).toEqual([
			{
				key: { remoteJid: '22222@s.whatsapp.net', fromMe: true, id: 'MSG_1' },
				update: {
					status: WAMessageStatus.ERROR,
					messageStubParameters: ['463', ACCOUNT_RESTRICTED_TEXT]
				}
			}
		])
	})

	it('refreshes reachout timelock once across a concurrent burst of 463 acks', async () => {
		let resolveFetch: ((value: unknown) => void) | undefined
		fetchAccountReachoutTimelock.mockImplementation(
			() =>
				new Promise(resolve => {
					resolveFetch = resolve
				})
		)

		for (let i = 1; i <= 5; i++) {
			sock.ws.emit('CB:ack,class:message', make463Ack(`MSG_${i}`, `2222${i}@s.whatsapp.net`))
		}

		await flushMicrotasks()

		expect(fetchAccountReachoutTimelock).toHaveBeenCalledTimes(1)
		expect(updates).toHaveLength(5)
		expect(query).toHaveBeenCalledTimes(5)

		resolveFetch?.({ isActive: true, enforcementType: 'DEFAULT' })
		await flushMicrotasks()
	})

	it('throttles sequential 463 acks within a burst and refreshes again after cooldown', async () => {
		sock.ws.emit('CB:ack,class:message', make463Ack('MSG_A', '22221@s.whatsapp.net'))
		await flushMicrotasks()
		expect(fetchAccountReachoutTimelock).toHaveBeenCalledTimes(1)

		await jest.advanceTimersByTimeAsync(1_000)
		sock.ws.emit('CB:ack,class:message', make463Ack('MSG_B', '22222@s.whatsapp.net'))
		sock.ws.emit('CB:ack,class:message', make463Ack('MSG_C', '22223@s.whatsapp.net'))
		await flushMicrotasks()
		expect(fetchAccountReachoutTimelock).toHaveBeenCalledTimes(1)

		await jest.advanceTimersByTimeAsync(60_000)
		sock.ws.emit('CB:ack,class:message', make463Ack('MSG_D', '22224@s.whatsapp.net'))
		await flushMicrotasks()
		expect(fetchAccountReachoutTimelock).toHaveBeenCalledTimes(2)
	})

	it('still emits the error update and recovers after cooldown when reachout timelock fetch fails', async () => {
		fetchAccountReachoutTimelock.mockRejectedValueOnce(new Error('iq failed'))

		sock.ws.emit('CB:ack,class:message', make463Ack('MSG_FAIL', '22221@s.whatsapp.net'))
		await flushMicrotasks()

		expect(fetchAccountReachoutTimelock).toHaveBeenCalledTimes(1)
		expect(updates).toHaveLength(1)
		expect(updates[0]!.update.status).toBe(WAMessageStatus.ERROR)

		await jest.advanceTimersByTimeAsync(60_000)
		sock.ws.emit('CB:ack,class:message', make463Ack('MSG_RETRY', '22222@s.whatsapp.net'))
		await flushMicrotasks()

		expect(fetchAccountReachoutTimelock).toHaveBeenCalledTimes(2)
	})
})
