import { EventEmitter } from 'events'
import type { AuthenticationCreds, WAMessage } from '../../Types'
import { initAuthCreds } from '../../Utils/auth-utils'
import { makeEventBuffer } from '../../Utils/event-buffer'
import type { ILogger } from '../../Utils/logger'
import {
	claimInboundMessage,
	isInboundMessageClaimed,
	noteDelivery,
	settleDelivery,
	startDelivery
} from '../../Utils/message-claim'
import { TtlCache } from '../../Utils/ttl-cache'

const GROUP = '120363000000000000@g.us'
const CONTACT = '100000000000000@lid'

const makeCreds = (): AuthenticationCreds => ({ ...initAuthCreds(), me: { id: '1234567890:1@s.whatsapp.net' } })
const makeCache = () => new TtlCache<boolean>({ stdTTL: 600 })
const makeMessage = (id: string, isInGroup = true): WAMessage => ({
	key: isInGroup ? { id, remoteJid: GROUP, participant: CONTACT } : { id, remoteJid: CONTACT },
	message: { conversation: id }
})

const deliver = async (creds: AuthenticationCreds, message: WAMessage, steps: ('isHeard' | 'isDone')[]) => {
	const cache = makeCache()
	const { key } = await claimInboundMessage(message, cache, creds.me?.id)
	startDelivery(message, creds, { key: key!, cache })
	for (const step of steps) noteDelivery(message, step)
}

/** as when a handler fails */
const undoDelivery = (message: WAMessage) => settleDelivery([message], [Promise.reject(new Error('failed'))])

/** as a new socket sees it */
const isKnown = (creds: AuthenticationCreds, id: string) => isInboundMessageClaimed(makeMessage(id), makeCache(), creds)

describe('a group message that comes again on the next socket', () => {
	it('is known once the app got it and the work on it is done, in any order', async () => {
		const creds = makeCreds()
		await deliver(creds, makeMessage('BOTH'), ['isHeard', 'isDone'])
		await deliver(creds, makeMessage('BUFFERED'), ['isDone', 'isHeard'])
		await deliver(creds, makeMessage('NOT-DONE'), ['isHeard', 'isHeard'])
		await deliver(creds, makeMessage('NOT-HEARD'), ['isDone', 'isDone'])
		await deliver(creds, makeMessage('NEITHER'), [])

		expect(await isKnown(creds, 'BOTH')).toBe(true)
		expect(await isKnown(creds, 'BUFFERED')).toBe(true)
		expect(await isKnown(creds, 'NOT-DONE')).toBe(false)
		expect(await isKnown(creds, 'NOT-HEARD')).toBe(false)
		expect(await isKnown(creds, 'NEITHER')).toBe(false)
	})

	it('is not known when a handler failed, before or after the work on it was done', async () => {
		const creds = makeCreds()
		const [before, after] = [makeMessage('BEFORE'), makeMessage('AFTER')]
		await deliver(creds, before, [])
		await undoDelivery(before)
		noteDelivery(before, 'isDone')
		await deliver(creds, after, ['isDone'])
		await undoDelivery(after)

		expect(await isKnown(creds, 'BEFORE')).toBe(false)
		expect(await isKnown(creds, 'AFTER')).toBe(false)
	})

	it('stays known when an older delivery of it fails after a newer one succeeded', async () => {
		const creds = makeCreds()
		const [older, newer] = [makeMessage('TWICE'), makeMessage('TWICE')]
		await deliver(creds, older, ['isDone'])
		await deliver(creds, newer, ['isHeard', 'isDone'])
		await undoDelivery(older)
		expect(await isKnown(creds, 'TWICE')).toBe(true)
	})

	it('can be claimed again when a listener failed', async () => {
		const creds = makeCreds()
		const cache = makeCache()
		const message = makeMessage('AGAIN')
		const { key } = await claimInboundMessage(message, cache, creds.me?.id)
		startDelivery(message, creds, { key: key!, cache })
		await undoDelivery(message)
		expect(await claimInboundMessage(message, cache, creds.me?.id)).toEqual({ duplicate: false, key })
	})

	it('is not forgotten because of many statuses, which are known as well', async () => {
		const creds = makeCreds()
		const status = (id: string): WAMessage => ({
			key: { id, remoteJid: 'status@broadcast', participant: CONTACT },
			message: { conversation: id }
		})
		await deliver(creds, makeMessage('GROUP'), ['isHeard', 'isDone'])
		for (let i = 0; i <= 200; i++) await deliver(creds, status(`STATUS-${i}`), ['isHeard', 'isDone'])
		expect(await isKnown(creds, 'GROUP')).toBe(true)
		expect(await isInboundMessageClaimed(status('STATUS-200'), makeCache(), creds)).toBe(true)
	})

	it('is known only for its own login', async () => {
		const creds = makeCreds()
		await deliver(creds, makeMessage('ONE'), ['isHeard', 'isDone'])
		expect(await isKnown(structuredClone(creds), 'ONE')).toBe(true)
		expect(await isKnown({ ...creds, me: { id: '1234567890:2@s.whatsapp.net' } }, 'ONE')).toBe(false)
		expect(await isKnown({ ...makeCreds(), me: creds.me }, 'ONE')).toBe(false)
	})

	it('is forgotten after two hundred others, not counting direct ones', async () => {
		const creds = makeCreds()
		for (let i = 0; i <= 200; i++) await deliver(creds, makeMessage(`GROUP-${i}`), ['isHeard', 'isDone'])
		for (let i = 0; i < 10; i++) await deliver(creds, makeMessage(`DIRECT-${i}`, false), ['isHeard', 'isDone'])
		expect(await isKnown(creds, 'GROUP-0')).toBe(false)
		expect(await isKnown(creds, 'GROUP-1')).toBe(true)
	})
})

describe('a group message counts as given', () => {
	const logger = { warn: () => {}, error: () => {}, debug: () => {}, trace: () => {} } as unknown as ILogger
	const tick = () => new Promise(resolve => setImmediate(resolve))
	const error = new Error('failed')
	const handlers = {
		returns() {},
		async 'is done later'() {
			await tick()
		},
		throws() {
			throw error
		},
		async 'rejects later'() {
			await tick()
			throw error
		}
	}

	/** An emitter whose rejections go to `failures`, as a test must not leave any unhandled */
	const setup = () => {
		const before = EventEmitter.captureRejections
		EventEmitter.captureRejections = true
		const ev = makeEventBuffer(logger)
		EventEmitter.captureRejections = before
		const failures: unknown[] = []
		const emitter = ev.on('agent.update', () => {}) as unknown as EventEmitter
		emitter.on('error', err => failures.push(err))
		const creds = makeCreds()
		const cache = makeCache()
		const claim = (id: string) => claimInboundMessage(makeMessage(id), cache, creds.me?.id, undefined, creds)
		const send = async (id: string) => {
			const message = makeMessage(id)
			const { key } = await claimInboundMessage(message, cache, creds.me?.id)
			startDelivery(message, creds, { key: key!, cache })
			noteDelivery(message, 'isDone')
			return () => ev.emit('messages.upsert', { messages: [message], type: 'notify' })
		}

		return { ev, emitter, failures, creds, claim, send }
	}

	describe.each(['on', 'once', 'process'] as const)('once a handler from `%s`', way => {
		it.each(Object.entries(handlers))('%s, or not', async (result, handler) => {
			const { ev, emitter, failures, creds, claim, send } = setup()
			if (way === 'process') ev.process(handler)
			else emitter[way]('messages.upsert', handler)
			const emit = await send('ONE')
			const isThrown = result === 'throws' && way !== 'process'
			if (isThrown) expect(emit).toThrow(error)
			else emit()
			for (let i = 0; i < 4; i++) await tick()

			const isGiven = result === 'returns' || result === 'is done later'
			expect(await isKnown(creds, 'ONE')).toBe(isGiven)
			expect((await claim('ONE')).duplicate).toBe(isGiven)
			// the app sees its rejection, and only once
			expect(failures).toEqual(isGiven || isThrown ? [] : [error])
		})
	})

	it('once a function that is not async has returned its promise, as only the app can know its result', async () => {
		const { ev, creds, send } = setup()
		ev.on('messages.upsert', () => new Promise<void>(() => {}))
		;(await send('ONE'))()
		await tick()
		expect(await isKnown(creds, 'ONE')).toBe(true)
	})

	it('only if all handlers are done', async () => {
		const { ev, creds, send } = setup()
		ev.on('messages.upsert', handlers.returns)
		ev.process(() => new Promise<void>(() => {}))
		;(await send('ONE'))()
		await tick()
		expect(await isKnown(creds, 'ONE')).toBe(false)
	})

	it('for a copy on the same socket also while the work on it goes on, once the handlers are done', async () => {
		const { claim, creds } = setup()
		const { key } = await claim('ONE')
		const message = makeMessage('ONE')
		startDelivery(message, creds, { key: key!, cache: makeCache() })
		await settleDelivery([message], [undefined])
		expect((await claim('ONE')).duplicate).toBe(true)
		// its work can still fail
		expect(await isKnown(creds, 'ONE')).toBe(false)
	})

	it('only if a handler was called with it, not with another one', async () => {
		const { ev, emitter, creds, claim, send } = setup()
		const got: string[] = []
		const sendOther = await send('B')
		ev.on('chats.update', () => void sendOther())
		emitter.once('messages.upsert', ({ messages }: { messages: WAMessage[] }) =>
			got.push(...messages.map(m => m.key.id!))
		)
		const sendFirst = await send('A')
		ev.buffer()
		ev.emit('chats.update', [{ id: GROUP, unreadCount: 1 }])
		sendFirst()
		ev.flush()
		await tick()
		expect(got).toEqual(['B'])
		expect(await isKnown(creds, 'B')).toBe(true)
		expect(await isKnown(creds, 'A')).toBe(false)
		expect((await claim('A')).duplicate).toBe(false)
	})

	it('not if nobody listens, and can then be claimed again', async () => {
		const { claim, creds, send } = setup()
		;(await send('ONE'))()
		await tick()
		expect(await isKnown(creds, 'ONE')).toBe(false)
		expect((await claim('ONE')).duplicate).toBe(false)
	})
})
