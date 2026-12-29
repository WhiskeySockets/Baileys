import P from 'pino'
import { makeEventBuffer } from '../../Utils/event-buffer'
import { InboundReceiver, receiverFor } from '../../Utils/inbound-decryption'

const logger = P({ level: 'silent' })

describe('the receivers of one login', () => {
	const open = (creds: object) => {
		const ev = makeEventBuffer(logger)
		return { ev, receiver: new InboundReceiver(creds, ev, logger) }
	}

	it('finds each socket by its emitter, and only until it is destroyed', async () => {
		const creds = {}
		const [first, second, third] = [open(creds), open(creds), open(creds)]
		for (const { ev, receiver } of [first, second, third]) expect(receiverFor(creds, ev)).toBe(receiver)

		first.receiver.beginDestroy(() => {})
		await first.receiver.finish()
		expect(receiverFor(creds, first.ev)).toBeUndefined()
		expect(receiverFor(creds, second.ev)).toBe(second.receiver)
		expect(receiverFor(creds, third.ev)).toBe(third.receiver)
	})

	it('keeps the new socket when the old one finishes twice', async () => {
		const creds = {}
		const [old, replacement] = [open(creds), open(creds)]
		old.receiver.beginDestroy(() => {})
		await old.receiver.finish()
		await old.receiver.finish()
		expect(receiverFor(creds, replacement.ev)).toBe(replacement.receiver)

		replacement.receiver.beginDestroy(() => {})
		await replacement.receiver.finish()
		expect(receiverFor(creds, replacement.ev)).toBeUndefined()
	})
})
