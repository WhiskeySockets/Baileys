import { jest } from '@jest/globals'
import { proto } from 'protococktail'
import type { BaileysEventMap, Chat, WAMessage, WAMessageKey } from '../../Types'
import { WAMessageStatus } from '../../Types'
import { makeEventBuffer } from '../../Utils/event-buffer'
import type { ILogger } from '../../Utils/logger'
import { updateMessageWithPollUpdate, updateMessageWithReaction, updateMessageWithReceipt } from '../../Utils/messages'

const logger = {
	level: 'silent',
	child: () => logger,
	trace: () => {},
	debug: () => {},
	info: () => {},
	warn: () => {},
	error: () => {}
} as unknown as ILogger

const CHAT = '1@lid'
const SNAPSHOT = proto.HistorySync.HistorySyncType.RECENT_CONVERSATIONS_ON_DEMAND
const ON_DEMAND = proto.HistorySync.HistorySyncType.ON_DEMAND
const keyOf = (id: string, remoteJid = CHAT): WAMessageKey => ({ remoteJid, id, fromMe: false })
const text = (id: string, remoteJid = CHAT): WAMessage => ({
	key: keyOf(id, remoteJid),
	message: { conversation: id },
	messageTimestamp: 1
})

type Emitter = ReturnType<typeof makeEventBuffer>
type Events = Partial<BaileysEventMap>

/** what processing a received message emits */
const receive = (ev: Emitter, message: WAMessage, chat: Partial<Chat> = {}) => {
	ev.emit('messages.upsert', { messages: [message], type: 'append' })
	ev.emit('chats.update', [{ id: message.key.remoteJid!, conversationTimestamp: 1, unreadCount: 1, ...chat }])
}

const setup = () => {
	const ev = makeEventBuffer(logger)
	const sent: Events[] = []
	ev.process(events => void sent.push(structuredClone(events)))
	ev.buffer()
	return { ev, sent }
}

describe('release()', () => {
	it('sends what is held and goes on holding', () => {
		const { ev, sent } = setup()
		receive(ev, text('A'))
		expect(ev.release()).toBe(true)
		expect(ev.isBuffering()).toBe(true)
		receive(ev, text('B'))
		expect(sent.map(events => events['messages.upsert']?.messages.map(({ key }) => key.id))).toEqual([['A']])

		ev.flush()
		expect(sent.map(events => events['messages.upsert']?.messages.map(({ key }) => key.id))).toEqual([['A'], ['B']])
		expect(ev.isBuffering()).toBe(false)
		ev.destroy()
	})

	it('does nothing when no events are held back', () => {
		const ev = makeEventBuffer(logger)
		expect(ev.release()).toBe(false)
		expect(ev.isBuffering()).toBe(false)
	})

	it('keeps the longest time events are held', () => {
		jest.useFakeTimers()
		try {
			const { ev, sent } = setup()
			jest.advanceTimersByTime(20_000)
			ev.release()
			receive(ev, text('A'))
			jest.advanceTimersByTime(10_000)
			expect(sent).toHaveLength(1)
			expect(ev.isBuffering()).toBe(false)
		} finally {
			jest.useRealTimers()
		}
	})

	it('does not end a buffer that a function started meanwhile', async () => {
		const { ev, sent } = setup()
		const work = ev.createBufferedFunction(async () => {
			receive(ev, text('A'))
			ev.release()
			receive(ev, text('B'))
		})
		await work()
		await new Promise(resolve => setTimeout(resolve, 150))
		expect(sent).toHaveLength(1)
		expect(ev.isBuffering()).toBe(true)
		ev.destroy()
	})

	it('holds events that a listener emits', () => {
		const { ev, sent } = setup()
		ev.on('messages.upsert', ({ messages }) => {
			if (messages[0]!.key.id === 'A') ev.emit('messages.update', [{ key: keyOf('A'), update: { starred: true } }])
		})
		receive(ev, text('A'))
		ev.release()
		expect(sent).toHaveLength(1)
		ev.flush()
		expect(sent[1]!['messages.update']).toEqual([{ key: keyOf('A'), update: { starred: true } }])
	})

	it('does not send messages again when a listener of them calls it', () => {
		const { ev, sent } = setup()
		ev.on('messages.upsert', () => void ev.release())
		receive(ev, text('A'))
		// another type sends out what is held
		ev.emit('messages.upsert', { messages: [text('B')], type: 'notify' })
		ev.release()
		ev.flush()
		const ids = sent.flatMap(events => events['messages.upsert']?.messages.map(({ key }) => key.id) || [])
		expect(ids).toEqual(['A', 'B'])
	})

	it('sends messages to every listener in order when one of them calls it', () => {
		const { ev } = setup()
		const ids: string[] = []
		ev.on('messages.upsert', ({ messages }) => {
			if (messages[0]!.key.id !== 'A') return
			ev.emit('messages.upsert', { messages: [text('B')], type: 'append' })
			ev.release()
		})
		ev.on('messages.upsert', ({ messages }) => void ids.push(...messages.map(({ key }) => key.id!)))
		receive(ev, text('A'))
		ev.release()
		ev.release()
		expect(ids).toEqual(['A', 'B'])
		ev.destroy()
	})

	it('loses nothing that still waits when a listener sends everything', () => {
		const { ev, sent } = setup()
		ev.on('messages.upsert', ({ messages }) => void (messages[0]!.key.id === 'A' && ev.flush()))
		receive(ev, text('A'))
		ev.emit('chats.delete', ['2@lid'])
		receive(ev, text('B', '2@lid'))
		ev.release()
		ev.flush()
		const ids = sent.flatMap(events => events['messages.upsert']?.messages.map(({ key }) => key.id) || [])
		expect(ids).toEqual(['A', 'B'])
	})

	it('goes on after a listener threw', () => {
		const { ev, sent } = setup()
		ev.on('messages.upsert', ({ messages }) => {
			if (messages[0]!.key.id === 'A') throw new Error('listener')
		})
		receive(ev, text('A'))
		expect(() => ev.release()).toThrow('listener')
		receive(ev, text('B'))
		ev.release()
		expect(sent.at(-1)!['messages.upsert']!.messages).toEqual([text('B')])
		ev.destroy()
	})

	it('sends changes of messages that were handed over with the next part, once', () => {
		const { ev, sent } = setup()
		for (const id of ['A', 'B', 'C']) receive(ev, text(id))
		ev.release()
		sent.length = 0

		const edited = { key: keyOf('A'), update: { message: { editedMessage: { message: { conversation: 'new' } } } } }
		const revoked = { key: keyOf('B'), update: { message: null } }
		const reaction = { key: keyOf('A'), reaction: { key: keyOf('R'), text: 'a' } }
		const receipt = { key: keyOf('A'), receipt: { userJid: CHAT, readTimestamp: 1 } }
		const unknown = { key: keyOf('X'), update: { message: null } }
		ev.emit('messages.update', [unknown, revoked, edited])
		ev.emit('messages.reaction', [reaction])
		ev.emit('message-receipt.update', [receipt])
		ev.emit('messages.delete', { keys: [keyOf('C')] })
		receive(ev, text('D'))
		ev.release()
		const changes = {
			'messages.upsert': { messages: [text('D')], type: 'append' },
			'messages.update': [edited, revoked],
			'messages.delete': { keys: [keyOf('C')] },
			'messages.reaction': [reaction],
			'message-receipt.update': [receipt]
		}
		expect(sent).toEqual([changes])
		ev.release()
		expect(sent).toHaveLength(1)
		ev.flush()
		// the message of this one may still come
		expect(sent[1]).toEqual({ 'chats.update': expect.anything(), 'messages.update': [unknown] })
	})

	it('deletes a message that comes again after its delete was handed over', () => {
		const { ev, sent } = setup()
		receive(ev, text('A'))
		ev.release()
		ev.emit('messages.delete', { keys: [keyOf('A')] })
		ev.release()
		ev.emit('messages.upsert', { messages: [text('A')], type: 'notify', requestId: 'REQ' })
		ev.flush()
		expect(sent.at(-1)!['messages.delete']).toEqual({ keys: [keyOf('A')] })
	})

	it('sends chats at the end, and their unread count without messages read in between', () => {
		const { ev, sent } = setup()
		ev.emit('chats.upsert', [{ id: CHAT, name: 'New' }])
		receive(ev, text('A'))
		receive(ev, text('B'))
		ev.release()
		expect(sent).toEqual([{ 'messages.upsert': { messages: [text('A'), text('B')], type: 'append' } }])

		ev.emit('messages.update', [{ key: keyOf('A'), update: { status: WAMessageStatus.READ } }])
		ev.release()
		ev.flush()
		expect(sent.slice(1)).toEqual([
			{ 'messages.update': [{ key: keyOf('A'), update: { status: WAMessageStatus.READ } }] },
			{ 'chats.upsert': [{ id: CHAT, name: 'New', conversationTimestamp: 1, unreadCount: 1 }] }
		])
	})

	it.each([0, 1, 2])('counts a message that is read twice only once, handed over after step %i', releaseAfter => {
		const { ev, sent } = setup()
		const read = () => ev.emit('messages.update', [{ key: keyOf('A'), update: { status: WAMessageStatus.READ } }])
		const steps = [() => receive(ev, text('A')), read, () => receive(ev, text('B')), read]
		steps.forEach((step, i) => {
			step()
			if (i === releaseAfter) ev.release()
		})
		ev.flush()
		const counts = sent.flatMap(events => events['chats.update'] || []).map(({ unreadCount }) => unreadCount || 0)
		expect(counts.reduce((sum, count) => sum + count, 0)).toBe(1)
	})

	it('sends a message that came after its chat was deleted after the delete', () => {
		const { ev, sent } = setup()
		ev.emit('chats.delete', [CHAT])
		ev.emit('messages.upsert', { messages: [text('A')], type: 'append' })
		ev.release()
		expect(sent).toEqual([])
		ev.flush()
		expect(Object.keys(sent[0]!)).toEqual(['chats.delete', 'messages.upsert'])
	})

	it('keeps messages of other chats behind one that waits for the delete of its chat', () => {
		const { ev, sent } = setup()
		ev.emit('messages.upsert', { messages: [text('B', '2@lid')], type: 'append' })
		ev.emit('chats.delete', [CHAT])
		for (const message of [text('C', '2@lid'), text('D'), text('E', '2@lid')]) {
			ev.emit('messages.upsert', { messages: [message], type: 'append' })
		}

		ev.release()
		ev.flush()
		const ids = sent.map(events => events['messages.upsert']?.messages.map(({ key }) => key.id))
		expect(ids).toEqual([
			['B', 'C'],
			['D', 'E']
		])
	})

	it.each([SNAPSHOT, ON_DEMAND])(
		'keeps a message in a history answer that was handed over before, type %i',
		syncType => {
			const change = { key: keyOf('A'), update: { starred: true } }
			const history = { chats: [], contacts: [], messages: [text('A')], syncType }
			const sendOut = [
				(ev: Emitter) => void ev.release(),
				(ev: Emitter) => void ev.emit('messages.upsert', { messages: [text('B')], type: 'notify' })
			]
			for (const send of sendOut) {
				const { ev, sent } = setup()
				receive(ev, text('A'))
				send(ev)
				ev.emit('messaging-history.set', structuredClone(history))
				ev.emit('messages.update', [structuredClone(change)])
				ev.flush()
				expect(sent[1]!['messaging-history.set']!.messages).toEqual([{ ...text('A'), starred: true }])
				// an app that knows the message may skip it in the history, so the change comes on its own too
				expect(sent[1]!['messages.update']).toEqual([change])
			}
		}
	)

	it('still holds messages when a listener throws as a message of another type sends them out', () => {
		const { ev, sent } = setup()
		let fails = true
		ev.on('messages.upsert', () => {
			if (fails) throw new Error('listener')
		})
		receive(ev, text('A'))
		expect(() => ev.emit('messages.upsert', { messages: [text('B')], type: 'notify' })).toThrow('listener')
		fails = false
		sent.length = 0
		ev.release()
		expect(sent).toEqual([{ 'messages.upsert': { messages: [text('A')], type: 'append' } }])
		ev.destroy()
	})

	it('sends the text of a message in a history snapshot when it was handed over unreadable', () => {
		const { ev, sent } = setup()
		const messageStubType = proto.WebMessageInfo.StubType.CIPHERTEXT
		ev.emit('messages.upsert', { messages: [{ key: keyOf('A'), messageStubType }], type: 'append' })
		ev.release()
		ev.emit('messaging-history.set', { chats: [], contacts: [], messages: [text('A')], syncType: SNAPSHOT })
		ev.flush()
		expect(sent[1]!['messaging-history.set']!.messages).toEqual([text('A')])
	})

	it.each([0, 1])(
		'keeps a change of a scheduled message until it is revealed, handed over after step %i',
		releaseAfter => {
			const { ev, sent } = setup()
			const upsert = (message: WAMessage) => ev.emit('messages.upsert', { messages: [message], type: 'notify' })
			const steps = [
				() => upsert({ ...text('A'), message: { conditionalRevealMessage: { revealKeyId: 'rk' } } }),
				() => ev.emit('messages.update', [{ key: keyOf('A'), update: { starred: true } }]),
				() => upsert({ ...text('A'), messageTimestamp: 5 })
			]
			steps.forEach((step, i) => {
				step()
				if (i === releaseAfter) ev.release()
			})
			ev.flush()
			const messages = sent.flatMap(events => events['messages.upsert']?.messages || [])
			expect(messages.at(-1)).toEqual({ ...text('A'), messageTimestamp: 5, starred: true })
		}
	)

	const revoke = { message: null, messageStubType: proto.WebMessageInfo.StubType.REVOKE }
	const edit = { message: { editedMessage: { message: { conversation: 'edited' } } } }
	it.each([
		['a revoke before', 'recovered', [revoke], []],
		['a revoke after', 'recovered', [], [revoke]],
		['an edit before', 'recovered', [edit], []],
		['an edit after', 'recovered', [], [edit]],
		['a revoke before', 'in a history snapshot', [revoke], []],
		['a revoke after', 'in a history snapshot', [], [revoke]],
		['a revoke before', 'in a history answer', [revoke], []],
		['a revoke after', 'in a history answer', [], [revoke]],
		['an edit after', 'in a history answer', [], [edit]]
	])('keeps %s the hand-over for a message that comes again %s', (_when, how, before, after) => {
		const { ev } = setup()
		const contents: unknown[] = []
		ev.process(events => {
			for (const { message } of events['messaging-history.set']?.messages || []) contents.push(message)
			for (const { message } of events['messages.upsert']?.messages || []) contents.push(message)
			for (const { update } of events['messages.update'] || []) contents.push(update.message)
		})
		const change = (update: Partial<WAMessage>) => ev.emit('messages.update', [{ key: keyOf('A'), update }])
		receive(ev, text('A'))
		before.forEach(change)
		ev.release()
		after.forEach(change)
		ev.release()
		if (how === 'recovered') {
			ev.emit('messages.upsert', { messages: [text('A')], type: 'notify', requestId: 'REQ' })
		} else {
			const syncType = how === 'in a history answer' ? ON_DEMAND : SNAPSHOT
			ev.emit('messaging-history.set', { chats: [], contacts: [], messages: [text('A')], syncType })
		}

		ev.flush()
		expect(contents.at(-1)).toEqual([...before, ...after][0]!.message)
	})
})

describe('a backlog in several parts', () => {
	const idOf = ({ remoteJid, id }: WAMessageKey) => `${remoteJid} ${id}`

	/** a small app: what is left of the events in the end */
	const makeApp = (ev: Emitter, keepsKnownMessages: boolean) => {
		const chats: Record<string, Partial<Chat>> = {}
		const messages: Record<string, Partial<WAMessage>> = {}
		const order: string[] = []
		// changes of a message that was deleted go nowhere
		const messageOf = (key: WAMessageKey) => (messages[idOf(key)] ?? {}) as WAMessage
		ev.process(events => {
			for (const chat of events['messaging-history.set']?.chats || []) chats[chat.id!] = chat
			for (const message of events['messaging-history.set']?.messages || []) {
				if (!keepsKnownMessages || !messages[idOf(message.key)]) messages[idOf(message.key)] = message
			}

			for (const chat of events['chats.upsert'] || []) chats[chat.id!] = { ...chats[chat.id!], ...chat }
			for (const id of events['chats.delete'] || []) delete chats[id]
			for (const update of events['chats.update'] || []) {
				const chat = (chats[update.id!] ??= {})
				const unreadCount = update.unreadCount! > 0 ? update.unreadCount! + Math.max(chat.unreadCount || 0, 0) : 0
				Object.assign(chat, update, update.unreadCount! > 0 ? { unreadCount } : {})
			}

			for (const message of events['messages.upsert']?.messages || []) {
				order.push(idOf(message.key))
				messages[idOf(message.key)] = message
			}

			for (const { key, update } of events['messages.update'] || []) {
				const { pollUpdates, ...rest } = update
				Object.assign(messageOf(key), rest)
				for (const vote of pollUpdates || []) updateMessageWithPollUpdate(messageOf(key), vote)
			}

			if (events['messages.delete'] && 'keys' in events['messages.delete']) {
				for (const key of events['messages.delete'].keys) delete messages[idOf(key)]
			}

			for (const { key, reaction } of events['messages.reaction'] || []) {
				updateMessageWithReaction(messageOf(key), reaction)
			}

			for (const { key, receipt } of events['message-receipt.update'] || []) {
				updateMessageWithReceipt(messageOf(key), receipt)
			}

			const clear = events['chats.clear']
			for (const [id, message] of clear ? Object.entries(messages) : []) {
				const isCovered = Number(message.messageTimestamp) <= Number(clear!.messageRange.lastMessageTimestamp)
				const isKept = clear!.keepStarred && message.starred
				if (message.key!.remoteJid === clear!.id && isCovered && !isKept) delete messages[id]
			}
		})
		return { chats, messages, order }
	}

	/** Runs the same made-up backlog, handing events over after every `every` steps. */
	const run = (seed: number, every: number) => {
		const random = (limit: number) => {
			seed = (seed * 1103515245 + 12345) & 0x7fffffff
			return Math.floor((seed / 0x7fffffff) * limit)
		}

		const ev = makeEventBuffer(logger)
		const app = makeApp(ev, seed % 2 === 0)
		const seen: { key: WAMessageKey; time: number; isGone?: boolean; isEdited?: boolean; isUnreadable?: boolean }[] = []
		const recovered = new Set<string>()
		ev.buffer()
		for (let step = 1; step <= 80; step++) {
			const old = seen.length ? seen[random(seen.length)] : undefined
			const kind = old && !old.isGone ? random(26) : 25
			const person = `${random(3)}@lid`
			// A read or a snapshot of a recovered message has a result of its own, also without handing over in parts.
			// A snapshot with the text of an unreadable one only helps if that was handed over, see the test above
			const wasRecovered = !!old && recovered.has(idOf(old.key))
			const unreadable = seen.filter(message => message.isUnreadable)
			if (unreadable.length && !random(6)) {
				// the phone sends one of them, which may be edited, revoked or deleted by now
				const message = unreadable[random(unreadable.length)]!
				message.isUnreadable = false
				recovered.add(idOf(message.key))
				const messages = [{ ...text(message.key.id!, message.key.remoteJid!), messageTimestamp: message.time }]
				ev.emit('messages.upsert', { messages, type: 'notify', requestId: `REQ${step}` })
			} else if ((kind === 0 || kind === 10) && !wasRecovered) {
				// the same one can be read several times
				ev.emit('messages.update', [{ key: old!.key, update: { status: WAMessageStatus.READ } }])
			} else if (kind === 1 && !old!.isEdited) {
				old!.isGone = true
				const messageStubType = proto.WebMessageInfo.StubType.REVOKE
				ev.emit('messages.update', [{ key: old!.key, update: { message: null, messageStubType } }])
			} else if (kind === 2) {
				old!.isEdited = true
				const message = { editedMessage: { message: { conversation: `edit ${step}` } } }
				ev.emit('messages.update', [{ key: old!.key, update: { message } }])
			} else if (kind === 3 && !old!.isEdited) {
				old!.isGone = true
				ev.emit('messages.delete', { keys: [old!.key] })
			} else if (kind === 4 || kind === 5) {
				const key = { ...old!.key, id: 'R', participant: person }
				ev.emit('messages.reaction', [{ key: old!.key, reaction: { key, text: ['a', 'b', ''][random(3)] } }])
			} else if (kind === 6) {
				ev.emit('message-receipt.update', [{ key: old!.key, receipt: { userJid: person, readTimestamp: step } }])
			} else if (kind === 7) {
				const pollUpdateMessageKey = { ...old!.key, id: `V${step}`, participant: person }
				const vote = { selectedOptions: [Buffer.from([random(3)])] }
				const pollUpdates = [{ pollUpdateMessageKey, vote, senderTimestampMs: step }]
				ev.emit('messages.update', [{ key: old!.key, update: { pollUpdates } }])
			} else if (kind === 8) {
				ev.emit('chats.update', [{ id: old!.key.remoteJid!, [['archived', 'pinned'][random(2)]!]: random(2) }])
			} else if (kind === 9) {
				ev.emit('chats.update', [{ id: old!.key.remoteJid!, unreadCount: random(2) - 1 }])
			} else if (kind === 11) {
				ev.emit('chats.upsert', [{ id: `${100 + random(8)}@lid`, name: `Name ${step}` }])
			} else if (kind === 12) {
				ev.emit('messages.update', [{ key: old!.key, update: { starred: !random(2) } }])
			} else if (kind === 13) {
				const messageRange = { lastMessageTimestamp: random(step + 10) }
				ev.emit('chats.clear', { id: old!.key.remoteJid!, keepStarred: !random(2), messageRange })
			} else if (kind === 14) {
				ev.emit('chats.delete', [old!.key.remoteJid!])
			} else if (kind === 15 && !wasRecovered && !old!.isUnreadable) {
				const id = old!.key.remoteJid!
				const chats = [{ id, ephemeralExpiration: step, ephemeralSettingTimestamp: 1 + random(80) }]
				const messages = [{ ...text(old!.key.id!, id), messageTimestamp: old!.time }]
				ev.emit('messaging-history.set', { chats, contacts: [], messages, syncType: SNAPSHOT })
			} else if (kind === 16 || kind === 17) {
				const key = keyOf(`M${step}`, `${100 + random(8)}@lid`)
				seen.push({ key, time: step, isUnreadable: true })
				const messageStubType = proto.WebMessageInfo.StubType.CIPHERTEXT
				ev.emit('messages.upsert', { messages: [{ key, messageStubType, messageTimestamp: step }], type: 'append' })
			} else {
				const message = { ...text(`M${step}`, `${100 + random(8)}@lid`), messageTimestamp: step }
				seen.push({ key: message.key, time: step })
				const timer = random(4) ? {} : { ephemeralExpiration: step, ephemeralSettingTimestamp: 1 + random(80) }
				receive(ev, message, { conversationTimestamp: step, ...timer })
			}

			if (step % every === 0) ev.release()
		}

		ev.flush()
		ev.destroy()
		// A message that is deleted before it was handed over never reaches the app. A recovered one goes out at once,
		// so only a message handed over before that has been in the app at its own place
		const order = app.order.filter(id => app.messages[id] && !recovered.has(id))
		return JSON.parse(JSON.stringify({ ...app, order })) as typeof app
	}

	it('leaves an app with the same chats and messages as in one part', () => {
		const different: unknown[] = []
		for (let seed = 1; seed <= 300; seed++) {
			const inOne = JSON.stringify(sorted(run(seed, 1_000)))
			for (const every of [1, 7, 25]) {
				if (JSON.stringify(sorted(run(seed, every))) !== inOne) different.push({ seed, every })
			}
		}

		expect(different).toEqual([])
	})
})

/** The same data with its fields in alphabetical order, and without empty ones */
const sorted = (value: unknown): unknown => {
	if (Array.isArray(value)) return value.map(sorted)
	if (!value || typeof value !== 'object') return value
	return Object.fromEntries(
		Object.entries(value)
			.filter(([, field]) => field !== null && !(Array.isArray(field) && !field.length))
			.sort(([a], [b]) => (a < b ? -1 : 1))
			.map(([name, field]) => [name, sorted(field)])
	)
}
