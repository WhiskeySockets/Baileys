import { setFlagsFromString } from 'v8'
import { runInNewContext } from 'vm'
import type { AuthenticationCreds, WAMessage } from '../../Types'
import { initAuthCreds } from '../../Utils/auth-utils'
import { makeEventBuffer } from '../../Utils/event-buffer'
import type { ILogger } from '../../Utils/logger'
import {
	claimInboundMessage,
	isInboundMessageClaimed,
	keepCopy,
	noteDelivery,
	startDelivery,
	undoDelivery
} from '../../Utils/message-claim'
import { TtlCache } from '../../Utils/ttl-cache'

setFlagsFromString('--expose-gc')
const collectGarbage = runInNewContext('gc') as () => void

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

	it('is not known when a listener failed late, before or after the work on it was done', async () => {
		const creds = makeCreds()
		const [before, after] = [makeMessage('BEFORE'), makeMessage('AFTER')]
		await deliver(creds, before, ['isHeard'])
		await undoDelivery(before)
		noteDelivery(before, 'isDone')
		await deliver(creds, after, ['isHeard', 'isDone'])
		await undoDelivery(after)

		expect(await isKnown(creds, 'BEFORE')).toBe(false)
		expect(await isKnown(creds, 'AFTER')).toBe(false)
	})

	it('stays known when an older delivery of it fails after a newer one succeeded', async () => {
		const creds = makeCreds()
		const [older, newer] = [makeMessage('TWICE'), makeMessage('TWICE')]
		await deliver(creds, older, ['isHeard', 'isDone'])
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

describe('a copy of a group message that comes while the app still has to get the first one', () => {
	const logger = { warn: () => {}, debug: () => {}, trace: () => {} } as unknown as ILogger

	it('is for the app if a listener throws, and only then', async () => {
		for (const isFailing of [true, false]) {
			const creds = makeCreds()
			const cache = makeCache()
			const message = makeMessage('ONE')
			const { key } = await claimInboundMessage(message, cache, creds.me?.id)
			startDelivery(message, creds, { key: key!, cache })
			noteDelivery(message, 'isDone')
			const given: string[] = []
			keepCopy(makeMessage('ONE'), creds, () => given.push('first copy'))
			keepCopy(makeMessage('ONE'), creds, () => given.push('last copy'))
			keepCopy(makeMessage('TWO'), creds, () => given.push('another message'))

			const ev = makeEventBuffer(logger)
			ev.on('messages.upsert', () => {
				if (isFailing) throw new Error('failed')
			})
			const send = () => ev.emit('messages.upsert', { messages: [message], type: 'notify' })
			if (isFailing) expect(send).toThrow('failed')
			else send()
			await new Promise(resolve => setImmediate(resolve))
			expect(given).toEqual(isFailing ? ['last copy'] : [])
			expect(await claimInboundMessage(makeMessage('ONE'), cache, creds.me?.id)).toEqual(
				isFailing ? { duplicate: false, key } : { duplicate: true }
			)
		}
	})

	it('is dropped if the app got the message from a newer socket before the first one failed', async () => {
		const creds = makeCreds()
		const older = makeMessage('ONE')
		await deliver(creds, older, ['isDone'])
		const given: string[] = []
		keepCopy(makeMessage('ONE'), creds, () => given.push('copy'))
		await deliver(creds, makeMessage('ONE'), ['isHeard', 'isDone'])
		await undoDelivery(older)
		expect(given).toEqual([])
	})

	it('is dropped if the app has put the message in again itself after the failure', async () => {
		const creds = makeCreds()
		const cache = makeCache()
		const message = makeMessage('ONE')
		const { key } = await claimInboundMessage(message, cache, creds.me?.id)
		startDelivery(message, creds, { key: key!, cache })
		await undoDelivery(message)
		// as `upsertMessage` does it
		await claimInboundMessage(makeMessage('ONE'), cache, creds.me?.id)

		let rounds = 0
		const receive = async () => {
			if (++rounds > 10) return
			const { duplicate } = await claimInboundMessage(makeMessage('ONE'), cache, creds.me?.id)
			if (duplicate) keepCopy(makeMessage('ONE'), creds, receive)
		}

		await receive()
		await new Promise(resolve => setImmediate(resolve))
		expect(rounds).toBe(2)
	})

	it.each(['is done', 'failed'])('is let go when the first one %s, also while the app keeps that', async result => {
		const creds = makeCreds()
		const cache = makeCache()
		const message = makeMessage('ONE')
		const { key } = await claimInboundMessage(message, cache, creds.me?.id)
		startDelivery(message, creds, { key: key!, cache })
		const keep = () => {
			const copy = makeMessage('ONE')
			keepCopy(copy, creds, () => copy.key)
			return new WeakRef(copy)
		}

		const copy = keep()
		if (result === 'failed') {
			await undoDelivery(message)
		} else {
			noteDelivery(message, 'isHeard')
			noteDelivery(message, 'isDone')
		}

		for (let i = 0; i < 5; i++) {
			await new Promise(resolve => setImmediate(resolve))
			collectGarbage()
		}

		expect(copy.deref()).toBeUndefined()
		expect(message.key.id).toBe('ONE')
	})

	it('is for the app at once if the first one has failed just before', async () => {
		const creds = makeCreds()
		const message = makeMessage('ONE')
		await deliver(creds, message, ['isDone'])
		await undoDelivery(message)
		const given: string[] = []
		keepCopy(makeMessage('ONE'), creds, () => given.push('copy'))
		expect(given).toEqual(['copy'])
	})
})
