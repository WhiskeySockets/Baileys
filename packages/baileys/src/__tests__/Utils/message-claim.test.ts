import type { AuthenticationCreds, WAMessage } from '../../Types'
import { initAuthCreds } from '../../Utils/auth-utils'
import {
	claimInboundMessage,
	isInboundMessageClaimed,
	noteDelivery,
	startDelivery,
	undoDelivery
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
	const { key } = await claimInboundMessage(message, makeCache(), creds.me?.id)
	startDelivery(message, key!, creds)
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
		undoDelivery(before)
		noteDelivery(before, 'isDone')
		await deliver(creds, after, ['isHeard', 'isDone'])
		undoDelivery(after)

		expect(await isKnown(creds, 'BEFORE')).toBe(false)
		expect(await isKnown(creds, 'AFTER')).toBe(false)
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
