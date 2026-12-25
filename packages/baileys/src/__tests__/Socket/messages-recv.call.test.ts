import { jest } from '@jest/globals'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { CallStanzaHandler, WACallEvent, WAMessage } from '../../Types'
import type { BinaryNode } from '../../WABinary'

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
	close() {}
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
const { WAMessageStubType } = await import('../../Types')
const { toNumber, unixTimestampSeconds } = await import('../../Utils')
const { encodeWAMessage } = await import('../../Utils/generics')
const { makeSession } = await import('../TestUtils/session')

const CALLER_LID = '100000000000000@lid'
const CALLER_PN = '15550000002@s.whatsapp.net'
const GROUP_JID = '120363000000000000@g.us'

const callStanza = (child: BinaryNode, attrs: BinaryNode['attrs'] = {}): BinaryNode => ({
	tag: 'call',
	attrs: { id: 'stanza-id', from: CALLER_LID, ...attrs },
	content: [{ ...child, attrs: { 'call-id': 'call-id', 'call-creator': CALLER_LID, ...child.attrs } }]
})

const setup = async () => {
	const { state, clear } = await makeSession()
	state.creds.me = { id: '15550000001:1@s.whatsapp.net', name: 'Test User' }
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		logger: DEFAULT_CONNECTION_CONFIG.logger.child({}),
		auth: state,
		markOnlineOnConnect: false
	})
	const calls: WACallEvent[] = []
	const upserts: WAMessage[] = []
	sock.ev.on('call', events => calls.push(...events))
	const debug = jest.spyOn(sock.logger, 'debug')
	/** Stanza ids Baileys sent its generic ack for. */
	const acked = () =>
		debug.mock.calls
			.filter(([, msg]) => msg === 'sent ack')
			.map(([obj]) => (obj as { recv: { attrs: BinaryNode['attrs'] } }).recv.attrs.id)
	sock.ev.on('messages.upsert', ({ messages }) => upserts.push(...messages))

	return {
		sock,
		calls,
		acked,
		/** Releases any buffered events, then returns every upserted message. */
		async flushedUpserts() {
			sock.ev.flush()
			await new Promise(resolve => setImmediate(resolve))
			return upserts
		},
		async receive(node: BinaryNode) {
			const [handle] = sock.ws.listeners('CB:call')
			if (!handle) {
				throw new Error('Missing call stanza handler')
			}

			await handle(node)
			return calls.at(-1)
		},
		async teardown() {
			try {
				await sock.end(undefined)
			} finally {
				await clear()
			}
		}
	}
}

describe('call stanzas', () => {
	let client: Awaited<ReturnType<typeof setup>>

	beforeEach(async () => {
		client = await setup()
	})

	afterEach(async () => {
		await client.teardown()
	})

	it('keeps the group JID and video flag through timeout and terminate', async () => {
		const attrs = { from: GROUP_JID, t: '1700000000' }
		await client.receive(
			callStanza({ tag: 'offer', attrs: { 'group-jid': GROUP_JID }, content: [{ tag: 'video', attrs: {} }] }, attrs)
		)

		const metadata = { chatId: GROUP_JID, from: CALLER_LID, groupJid: GROUP_JID, isGroup: true, isVideo: true }
		const timeout = await client.receive(callStanza({ tag: 'terminate', attrs: { reason: 'timeout' } }, attrs))
		expect(timeout).toMatchObject({ status: 'timeout', ...metadata })

		const terminate = await client.receive(callStanza({ tag: 'terminate', attrs: {} }, attrs))
		expect(terminate).toMatchObject({ status: 'terminate', ...metadata })
		expect(await client.flushedUpserts()).toContainEqual(
			expect.objectContaining({
				key: expect.objectContaining({ remoteJid: GROUP_JID }),
				messageStubType: WAMessageStubType.CALL_MISSED_GROUP_VIDEO
			})
		)
	})

	it('upserts a redelivered call offer once', async () => {
		// WhatsApp redelivers a stanza when the ack is slow, a second upsert made each consumer act twice
		const offer = callStanza({
			tag: 'offer',
			attrs: { 'group-jid': GROUP_JID },
			content: [{ tag: 'video', attrs: {} }]
		})

		await client.receive(offer)
		// flush first, because the event buffer already merges a duplicate inside one buffer window
		await client.flushedUpserts()
		await client.receive(offer)

		const redelivered = (await client.flushedUpserts()).filter(msg => msg.key.id === 'call-id')

		expect(redelivered).toHaveLength(1)
	})

	// Caller PN comes from the cached offer only. Deleting the mapping store
	// means a terminate that arrives after the cache was dropped (or from
	// another device/process, or with an unknown call-id) no longer resolves a
	// caller PN; that's intentional given the offer metadata is unauthenticated.
	it('keeps the offered caller phone JID while the offer is still cached', async () => {
		const offeredPn = '15550000002:3@s.whatsapp.net'
		await client.receive(callStanza({ tag: 'offer', attrs: { caller_pn: offeredPn } }))

		const timeout = await client.receive(callStanza({ tag: 'terminate', attrs: { reason: 'timeout' } }))
		expect(timeout).toMatchObject({ status: 'timeout', callerPn: offeredPn })
	})

	it('does not write a LID mapping from an unauthenticated call offer', async () => {
		await client.receive(callStanza({ tag: 'offer', attrs: { caller_pn: CALLER_PN } }))

		expect(await client.sock.signalRepository.lidMapping.getLIDForPN(CALLER_PN, { useUSync: false })).toBeNull()

		const reverseKey = '100000000000000_reverse'
		expect(await client.sock.authState.keys.get('lid-mapping', [reverseKey])).toEqual({})

		// first terminate still reads the cached offer
		const cached = await client.receive(callStanza({ tag: 'terminate', attrs: {} }))
		expect(cached).toMatchObject({ status: 'terminate', callerPn: CALLER_PN, chatId: CALLER_LID, from: CALLER_LID })

		// once the cache is dropped, the offer's caller_pn cannot be resolved either
		const afterCache = await client.receive(callStanza({ tag: 'terminate', attrs: {} }))
		expect(afterCache).toMatchObject({ status: 'terminate', chatId: CALLER_LID, from: CALLER_LID })
		expect(afterCache?.callerPn).toBeUndefined()

		const unknownCall = await client.receive(callStanza({ tag: 'terminate', attrs: { 'call-id': 'another-call' } }))
		expect(unknownCall?.callerPn).toBeUndefined()
	})

	it('emits an offer before a terminate for the same call that arrives while the offer is processing', async () => {
		await Promise.all([
			client.receive(callStanza({ tag: 'offer', attrs: { caller_pn: CALLER_PN } })),
			client.receive(callStanza({ tag: 'terminate', attrs: {} }))
		])
		expect(client.calls.map(call => call.status)).toEqual(['offer', 'terminate'])
	})

	it.each(['reject', 'accept', 'terminate'])('drops cached offer metadata after %s', async tag => {
		await client.receive(callStanza({ tag: 'offer', attrs: { 'group-jid': GROUP_JID } }))
		const end = await client.receive(callStanza({ tag, attrs: {} }))
		expect(end).toMatchObject({ status: tag, groupJid: GROUP_JID })

		const next = await client.receive(callStanza({ tag: 'terminate', attrs: {} }))
		expect(next).toMatchObject({ status: 'terminate' })
		expect(next?.groupJid).toBeUndefined()
	})

	it('uses the current time for a call event and missed-call stub when t is missing', async () => {
		const before = Date.now()
		const timeout = await client.receive(callStanza({ tag: 'terminate', attrs: { reason: 'timeout' } }))
		expect(timeout).toMatchObject({ status: 'timeout' })
		expect(timeout?.date.getTime()).toBeGreaterThanOrEqual(before)
		expect(timeout?.date.getTime()).toBeLessThanOrEqual(Date.now())

		const [missedCall] = await client.flushedUpserts()
		expect(missedCall).toMatchObject({
			key: { remoteJid: CALLER_LID },
			messageStubType: WAMessageStubType.CALL_MISSED_VOICE
		})
		expect(toNumber(missedCall?.messageTimestamp)).toBe(unixTimestampSeconds(timeout?.date))
	})
})

describe('call stanza handler', () => {
	let client: Awaited<ReturnType<typeof setup>>

	/** the offline queue drains on its own, so a fixed delay is too short on a slow machine */
	const waitForCalls = async (count: number) => {
		const deadline = Date.now() + 4000
		while (client.calls.length < count && Date.now() < deadline) {
			await new Promise(resolve => setTimeout(resolve, 5))
		}

		// the last call's ack goes out after its event
		await new Promise(resolve => setTimeout(resolve, 5))
	}

	beforeEach(async () => {
		client = await setup()
	})

	afterEach(async () => {
		await client.teardown()
	})

	it('acks every call stanza when no handler is set', async () => {
		await client.receive(callStanza({ tag: 'offer', attrs: {} }, { id: 'a' }))
		await client.receive(callStanza({ tag: 'terminate', attrs: {} }, { id: 'b' }))
		expect(client.acked()).toEqual(['a', 'b'])
	})

	it('sees each stanza before Baileys emits the call event, and still emits it', async () => {
		const seen: string[] = []
		client.sock.setCallStanzaHandler(node => {
			seen.push(`${node.attrs.id}:${client.calls.length}`)
			return { ack: 'baileys' }
		})
		await client.receive(callStanza({ tag: 'offer', attrs: {} }, { id: 'a' }))
		await client.receive(callStanza({ tag: 'terminate', attrs: {} }, { id: 'b' }))

		expect(seen).toEqual(['a:0', 'b:1'])
		expect(client.calls.map(call => call.status)).toEqual(['offer', 'terminate'])
		expect(client.acked()).toEqual(['a', 'b'])
	})

	it('calls the handler in arrival order even when stanzas are processed concurrently', async () => {
		const seen: string[] = []
		client.sock.setCallStanzaHandler(async node => {
			seen.push(node.attrs.id!)
			await new Promise(resolve => setTimeout(resolve, node.attrs.id === 'a' ? 20 : 0))
		})
		await Promise.all([
			client.receive(callStanza({ tag: 'offer', attrs: {} }, { id: 'a' })),
			client.receive(callStanza({ tag: 'terminate', attrs: {} }, { id: 'b' }))
		])
		expect(seen).toEqual(['a', 'b'])
		expect(client.acked().sort()).toEqual(['a', 'b'])
	})

	it('skips the generic ack only for stanzas the handler owns', async () => {
		client.sock.setCallStanzaHandler(async node => ({ ack: node.attrs.id === 'typed' ? 'handled' : 'baileys' }))
		await client.receive(callStanza({ tag: 'offer', attrs: {} }, { id: 'generic' }))
		await client.receive(callStanza({ tag: 'video', attrs: {} }, { id: 'typed' }))
		await client.receive(callStanza({ tag: 'terminate', attrs: {} }, { id: 'none' }))

		expect(client.acked()).toEqual(['generic', 'none'])
		expect(client.calls).toHaveLength(3)
	})

	it('waits for the handler before acking', async () => {
		let release!: () => void
		client.sock.setCallStanzaHandler(() => new Promise<void>(resolve => (release = resolve)))
		const done = client.receive(callStanza({ tag: 'offer', attrs: {} }, { id: 'a' }))
		await new Promise(resolve => setTimeout(resolve, 10))
		expect(client.calls).toHaveLength(1)
		expect(client.acked()).toEqual([])

		release()
		await done
		expect(client.acked()).toEqual(['a'])
	})

	it.each([
		[
			'throws',
			() => {
				throw new Error('boom')
			}
		],
		['rejects', () => Promise.reject(new Error('boom'))],
		['returns nothing', () => undefined]
	])('falls back to the generic ack when the handler %s', async (_, handler) => {
		client.sock.setCallStanzaHandler(handler)
		await client.receive(callStanza({ tag: 'offer', attrs: {} }, { id: 'a' }))
		expect(client.acked()).toEqual(['a'])
		expect(client.calls).toHaveLength(1)
	})

	it('acks again after the handler is removed', async () => {
		client.sock.setCallStanzaHandler(() => ({ ack: 'handled' }))
		await client.receive(callStanza({ tag: 'offer', attrs: {} }, { id: 'a' }))
		client.sock.setCallStanzaHandler(undefined)
		await client.receive(callStanza({ tag: 'terminate', attrs: {} }, { id: 'b' }))
		expect(client.acked()).toEqual(['b'])
	})

	it('handles offline call stanzas in order and honours the decision', async () => {
		const seen: string[] = []
		client.sock.setCallStanzaHandler(node => {
			seen.push(node.attrs.id!)
			return { ack: node.attrs.id === 'b' ? 'handled' : 'baileys' }
		})
		await client.receive(callStanza({ tag: 'offer', attrs: {} }, { id: 'a', offline: '1' }))
		await client.receive(callStanza({ tag: 'terminate', attrs: {} }, { id: 'b', offline: '1' }))
		await waitForCalls(2)

		expect(seen).toEqual(['a', 'b'])
		expect(client.acked()).toEqual(['a'])
		expect(client.calls.map(call => call.offline)).toEqual([true, true])
	})

	it('keeps arrival order when a live stanza arrives while offline ones are queued', async () => {
		const seen: string[] = []
		let releaseA!: () => void
		const aDecided = new Promise<void>(resolve => (releaseA = resolve))
		client.sock.setCallStanzaHandler(async node => {
			seen.push(node.attrs.id!)
			// 'a' is still undecided when 'b' and 'c' arrive
			if (node.attrs.id === 'a') await aDecided
			return { ack: node.attrs.id === 'b' ? 'handled' : 'baileys' }
		})
		await client.receive(callStanza({ tag: 'offer', attrs: {} }, { id: 'a', offline: '1' }))
		await client.receive(callStanza({ tag: 'terminate', attrs: {} }, { id: 'b', offline: '1' }))
		await client.receive(callStanza({ tag: 'offer', attrs: {} }, { id: 'c' }))

		expect(seen).toEqual(['a', 'b', 'c'])
		expect(client.acked()).toEqual(['c'])

		releaseA()
		await waitForCalls(3)
		expect(client.acked().sort()).toEqual(['a', 'c'])
		expect(client.calls).toHaveLength(3)
	})

	/** keeps the offline queue busy until `finishMessage()` */
	const receiveSlowOfflineMessage = () => {
		let finishMessage!: () => void
		const decrypting = new Promise<void>(resolve => (finishMessage = resolve))
		const decryptMessage = jest.fn(async () => {
			await decrypting
			return encodeWAMessage({ conversation: 'hi' })
		})
		client.sock.signalRepository.decryptMessage = decryptMessage
		client.sock.ws.emit('CB:message', {
			tag: 'message',
			attrs: { id: 'slow', from: CALLER_LID, type: 'text', t: '1700000000', offline: '1' },
			content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: Buffer.from('x') }]
		})
		return { decryptMessage, finishMessage }
	}

	it.each<[string, CallStanzaHandler | undefined, number]>([
		['is emitted on arrival with a handler', () => ({ ack: 'handled' }), 1],
		['waits for its turn without a handler', undefined, 0]
	])('an offline call behind a slow offline message %s', async (_, handler, callsOnArrival) => {
		const { decryptMessage, finishMessage } = receiveSlowOfflineMessage()
		client.sock.setCallStanzaHandler(handler)
		await client.receive(callStanza({ tag: 'offer', attrs: {} }, { offline: '1' }))
		await new Promise(resolve => setTimeout(resolve, 50))
		expect(decryptMessage).toHaveBeenCalledTimes(1)
		expect(client.calls).toHaveLength(callsOnArrival)

		finishMessage()
		await waitForCalls(1)
		// long enough for a second event, if the queue handled the call again
		await new Promise(resolve => setTimeout(resolve, 20))
		expect(client.calls).toHaveLength(1)
	})
	it('keeps the order of a call when the handler is set while its offer is still queued', async () => {
		const { finishMessage } = receiveSlowOfflineMessage()
		const offline = { offline: '1' }
		await client.receive(callStanza({ tag: 'offer', attrs: {}, content: [{ tag: 'video', attrs: {} }] }, offline))
		client.sock.setCallStanzaHandler(() => ({ ack: 'handled' }))
		await client.receive(callStanza({ tag: 'terminate', attrs: { reason: 'timeout' } }, offline))
		await new Promise(resolve => setTimeout(resolve, 20))
		finishMessage()
		await waitForCalls(2)
		expect(client.calls.map(call => call.status)).toEqual(['offer', 'timeout'])
		expect(client.calls[1]).toMatchObject({ isVideo: true })

		// the queue has no call left, so the next one is emitted on arrival again
		const { finishMessage: finishNext } = receiveSlowOfflineMessage()
		await client.receive(callStanza({ tag: 'offer', attrs: { 'call-id': 'next' } }, offline))
		await new Promise(resolve => setTimeout(resolve, 20))
		expect(client.calls).toHaveLength(3)
		finishNext()
	})
})
