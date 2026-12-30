import { jest } from '@jest/globals'
import P from 'pino'
import { proto } from 'protococktail'
import type { BaileysEventMap, ChatUpdate, WAMessage } from '../../Types'
import { sendDueEvents, whenEventSent } from '../../Utils/due-events'
import { makeEventBuffer } from '../../Utils/event-buffer'
import { startFirstSync } from '../../Utils/first-sync-settings'

const { INITIAL_BOOTSTRAP, RECENT, PUSH_NAME, ON_DEMAND, RECENT_CONVERSATIONS_ON_DEMAND } =
	proto.HistorySync.HistorySyncType
const A = 'a@s.whatsapp.net'
const B = 'b@s.whatsapp.net'

type History = BaileysEventMap['messaging-history.set']

const message = (id: string, remoteJid = A): WAMessage => ({
	key: { remoteJid, id, fromMe: false },
	message: { conversation: id }
})
const chunk = (part: Partial<History> = {}): History => ({ chats: [], contacts: [], messages: [], ...part })
const normal = (part: Partial<History> = {}) => chunk({ syncType: RECENT, isLatest: false, ...part })
const answer = (id: string, part: Partial<History> = {}) =>
	chunk({ syncType: ON_DEMAND, isLatest: undefined, peerDataRequestSessionId: id, ...part })

const open = () => {
	const ev = makeEventBuffer(P({ level: 'silent' }))
	/** the names of the events that came together */
	const batches: string[][] = []
	const history: History[] = []
	const listen = () =>
		ev.process(events => {
			batches.push(Object.keys(events))
			if (events['messaging-history.set']) history.push(events['messaging-history.set'])
		})
	const add = (...chunks: History[]) => chunks.forEach(part => ev.emit('messaging-history.set', part))
	const requests = () => history.map(({ peerDataRequestSessionId }) => peerDataRequestSessionId ?? null)
	const summary = () =>
		history.map(({ peerDataRequestSessionId, progress, isLatest, chats, messages }) => ({
			request: peerDataRequestSessionId ?? null,
			progress,
			isLatest,
			chats: chats.map(({ id }) => id),
			messages: messages.map(({ key }) => key.id)
		}))
	const finish = () => {
		ev.flush()
		ev.destroy()
	}

	return { ev, batches, history, listen, add, requests, summary, finish }
}

describe('history of requests in the buffer', () => {
	it('sends a full first sync and live messages as one batch, as without requests', () => {
		const { ev, batches, listen, add, summary, finish } = open()
		listen()
		ev.buffer()
		const first = { syncType: INITIAL_BOOTSTRAP, progress: 10, isLatest: true }
		add(chunk({ ...first, chats: [{ id: A }], messages: [message('1')] }))
		add(chunk({ syncType: PUSH_NAME, isLatest: false, contacts: [{ id: A, notify: 'A' }] }))
		ev.emit('messages.upsert', { messages: [message('live')], type: 'notify' })
		add(normal({ progress: 100, peerDataRequestSessionId: null, chats: [{ id: B }], messages: [message('2', B)] }))
		finish()
		expect(batches).toEqual([['messaging-history.set', 'messages.upsert']])
		expect(summary()).toEqual([{ request: null, progress: 100, isLatest: true, chats: [A, B], messages: ['1', '2'] }])
	})

	it('sends what was held before an answer, the answer, and what came after it, in that order', () => {
		const { ev, batches, listen, add, summary, finish } = open()
		listen()
		ev.buffer()
		ev.emit('messages.upsert', { messages: [message('live')], type: 'notify' })
		add(normal({ progress: 40, isLatest: true, chats: [{ id: A }] }))
		add(answer('r', { progress: 100, messages: [message('old')] }))
		ev.emit('messages.upsert', { messages: [message('live 2')], type: 'notify' })
		add(normal({ progress: 60, messages: [message('recent')] }))
		finish()
		expect(batches).toEqual([
			['messaging-history.set', 'messages.upsert'],
			['messaging-history.set', 'messages.upsert'],
			['messaging-history.set']
		])
		expect(summary()).toEqual([
			{ request: null, progress: 40, isLatest: true, chats: [A], messages: [] },
			{ request: 'r', progress: 100, isLatest: undefined, chats: [], messages: ['old'] },
			{ request: null, progress: 60, isLatest: false, chats: [], messages: ['recent'] }
		])
	})

	it('joins the chunks of one request, but never two requests', () => {
		const { ev, listen, add, summary, finish } = open()
		listen()
		ev.buffer()
		add(
			answer('x', { progress: 25, messages: [message('x1')] }),
			answer('x', { progress: 50, messages: [message('x2')] })
		)
		add(answer('y', { progress: 30, messages: [message('y1')] }))
		add(answer('x', { progress: 100, messages: [message('x3')] }))
		finish()
		const empty = { isLatest: undefined, chats: [] }
		expect(summary()).toEqual([
			{ request: 'x', progress: 50, messages: ['x1', 'x2'], ...empty },
			{ request: 'y', progress: 30, messages: ['y1'], ...empty },
			{ request: 'x', progress: 100, messages: ['x3'], ...empty }
		])
	})

	it('goes on with a request after a disconnect sent its first chunk', () => {
		const { ev, listen, add, summary, finish } = open()
		listen()
		ev.buffer()
		add(answer('x', { progress: 50, messages: [message('x1')] }), answer('y', { messages: [message('y1')] }))
		// the socket flushes when the connection ends
		ev.flush()
		ev.buffer()
		add(answer('x', { progress: 100, messages: [message('x1'), message('x2')] }))
		finish()
		expect(summary().map(({ request, progress, messages }) => [request, progress, messages])).toEqual([
			['x', 50, ['x1']],
			['y', undefined, ['y1']],
			['x', 100, ['x2']]
		])
	})

	it('keeps a contact as each request had it', () => {
		const { ev, history, listen, add, finish } = open()
		listen()
		ev.buffer()
		add(answer('a', { contacts: [{ id: A, name: 'first' }] }), answer('b', { contacts: [{ id: A, name: 'second' }] }))
		finish()
		expect(history.map(({ contacts }) => contacts)).toEqual([[{ id: A, name: 'first' }], [{ id: A, name: 'second' }]])
	})

	it('sends a deleted chat that another request brings back with that request', () => {
		const { ev, history, batches, listen, add, finish } = open()
		listen()
		ev.buffer()
		add(answer('a', { chats: [{ id: A, name: 'old' }] }))
		ev.emit('chats.delete', [A])
		add(answer('b', { syncType: RECENT_CONVERSATIONS_ON_DEMAND, chats: [{ id: A, name: 'new' }] }))
		finish()
		expect(batches).toEqual([['messaging-history.set', 'chats.delete'], ['messaging-history.set']])
		expect(history.map(({ chats }) => chats.map(({ name }) => name))).toEqual([[], ['new']])
	})

	it('keeps the order of LID pairs, so the current one comes last', () => {
		const { ev, history, listen, add, finish } = open()
		listen()
		ev.buffer()
		const pair = (pn: string) => ({ lidPnMappings: [{ lid: '1@lid', pn }] })
		add(answer('a', pair(A)), answer('b', pair(B)), answer('a', pair(A)))
		finish()
		expect(history.flatMap(({ lidPnMappings }) => lidPnMappings!.map(({ pn }) => pn))).toEqual([A, B, A])
	})

	it('adds imported group history to the history that came last', () => {
		const { ev, listen, add, summary, finish } = open()
		listen()
		ev.buffer()
		add(answer('a'), answer('b'), answer('a'), chunk({ messages: [message('imported')] }))
		finish()
		expect(summary().map(({ request, messages }) => [request, messages])).toEqual([
			['a', []],
			['b', []],
			['a', ['imported']]
		])
	})

	it('shows a condition a buffer that is not empty while it holds a chat', () => {
		const { ev, add, finish } = open()
		ev.buffer()
		add(answer('a', { chats: [{ id: A }] }))
		const seen: unknown[] = []
		const conditional: ChatUpdate['conditional'] = ({ historySets }) => {
			seen.push([historySets.empty, Object.keys(historySets.chats)])
			return false
		}

		ev.emit('chats.update', [{ id: A, conditional }])
		finish()
		expect(seen).toEqual([[false, [A]]])
	})

	it('sends an unread reset before the count that comes after it', () => {
		const { ev, listen, add, batches, finish } = open()
		listen()
		ev.buffer()
		add(normal())
		ev.emit('chats.update', [{ id: A, unreadCount: 0 }])
		ev.emit('chats.update', [{ id: A, unreadCount: 1 }])
		add(answer('a'))
		finish()
		expect(batches).toEqual([['chats.update'], ['messaging-history.set', 'chats.update'], ['messaging-history.set']])
	})

	it('sends held history at once and goes on buffering', async () => {
		const { ev, listen, add, requests } = open()
		listen()
		const states: boolean[] = []
		ev.on('messaging-history.set', () => states.push(ev.isBuffering()))
		await ev.createBufferedFunction(async () => {
			await ev.createBufferedFunction(async () => add(answer('a'), answer('b')))()
			expect(requests()).toEqual(['a'])
			sendDueEvents(ev)
			expect(requests()).toEqual(['a'])
		})()
		expect(ev.isBuffering()).toBe(true)
		sendDueEvents(ev)
		expect(requests()).toEqual(['a', 'b'])
		expect(states).toEqual([true, false])
		expect(ev.isBuffering()).toBe(false)
		ev.destroy()
	})

	it.each(['flush', 'buffer', 'request', 'destroy'])(
		'gives all listeners the older history first when one of them calls %s',
		action => {
			const { ev, add, finish } = open()
			const seen: string[][] = [[], []]
			const record = (index: number) =>
				ev.on('messaging-history.set', event => seen[index]!.push(event.peerDataRequestSessionId!))
			record(0)
			ev.on('messaging-history.set', ({ peerDataRequestSessionId }) => {
				if (peerDataRequestSessionId !== 'a') return
				if (action === 'flush') ev.flush()
				if (action === 'buffer') ev.buffer()
				if (action === 'request') add(answer('c'))
				if (action === 'destroy') ev.destroy()
			})
			record(1)
			ev.buffer()
			add(answer('a'), answer('b'))
			finish()
			const expected = { request: ['a', 'c', 'b'], destroy: ['a'] }[action] ?? ['a', 'b']
			expect(seen).toEqual([expected, expected])
		}
	)

	it('waits before the next events of a function after it sent held history', async () => {
		jest.useFakeTimers()
		const { ev, listen, add, requests } = open()
		try {
			listen()
			await ev.createBufferedFunction(async () => add(answer('a'), answer('b')))()
			jest.advanceTimersByTime(1)
			expect(requests()).toEqual(['a'])
			jest.advanceTimersByTime(100)
			expect(requests()).toEqual(['a', 'b'])
		} finally {
			ev.destroy()
			jest.useRealTimers()
		}
	})

	it('sends everything when listeners fail, and gives a caller only the errors of its own events', () => {
		const { ev, listen, add, requests } = open()
		ev.on('messaging-history.set', ({ peerDataRequestSessionId }) => {
			throw new Error(peerDataRequestSessionId!)
		})
		listen()
		ev.buffer()
		add(answer('a'), answer('b'))
		expect(requests()).toEqual(['a'])
		expect(() => ev.flush()).toThrow('b')
		expect(requests()).toEqual(['a', 'b'])
		ev.destroy()
	})

	it.each([
		['when the history of another request arrives', 'b', 1],
		['only on a flush without other history', 'a', 0]
	])('throws once for held history that can not be put together: %s', (_, next, reads) => {
		const { ev, add } = open()
		let count = 0
		const status = {
			key: { id: 'status', fromMe: true },
			get messageTimestamp(): number {
				count++
				throw new Error('bad timestamp')
			}
		}
		ev.buffer()
		add(answer('a', { statuses: [status] }))
		const addNext = () => add(answer(next))
		if (reads) expect(addNext).toThrow('bad timestamp')
		else addNext()
		expect(count).toBe(reads)
		expect(() => ev.flush()).toThrow('bad timestamp')
		expect(count).toBe(reads + 1)
		ev.destroy()
	})

	it('sends what was held before an answer that fails', () => {
		const { ev, listen, add, requests, finish } = open()
		listen()
		ev.buffer()
		let isFailing = false
		const conditional = () => {
			if (isFailing) throw new Error('condition failed')
			return undefined
		}

		ev.emit('chats.update', [{ id: B, pinned: 1, conditional }])
		add(answer('a'))
		isFailing = true
		expect(() => add(answer('b', { chats: [{ id: B }] }))).toThrow('condition failed')
		expect(requests()).toEqual(['a'])
		finish()
	})

	it('sends a placeholder before the message that replaces it', () => {
		const { ev, add, finish } = open()
		const seen: unknown[] = []
		ev.on('messages.upsert', ({ messages }) => seen.push(...messages.map(({ message }) => message?.conversation)))
		ev.buffer()
		add(normal())
		ev.emit('messages.upsert', { messages: [{ ...message('1'), message: undefined }], type: 'notify' })
		add(answer('a'))
		ev.emit('messages.upsert', { messages: [message('1')], type: 'notify', requestId: 'resend' })
		finish()
		expect(seen).toEqual([undefined, '1'])
	})

	it('tells who waits for an event as soon as it was sent', async () => {
		const { ev, listen, add, requests, finish } = open()
		listen()
		ev.on('messaging-history.set', () => {
			throw new Error('listener failed')
		})
		ev.buffer()
		const told: string[] = []
		const wait = (id: string) => whenEventSent(ev)!.then(() => told.push(id))
		add(answer('a'))
		const first = wait('a')
		add(answer('b'))
		const second = wait('b')
		await first
		expect([requests(), told]).toEqual([['a'], ['a']])
		expect(finish).toThrow('listener failed')
		await second
		expect([requests(), told]).toEqual([
			['a', 'b'],
			['a', 'b']
		])
		ev.destroy()
	})

	it('sends a live LID pair after the older one of a request', () => {
		const { ev, add, finish } = open()
		const seen: string[] = []
		ev.on('messaging-history.set', ({ lidPnMappings }) => lidPnMappings?.forEach(({ pn }) => seen.push(pn)))
		ev.on('lid-mapping.update', ({ pn }) => seen.push(pn))
		ev.buffer()
		add(answer('a', { lidPnMappings: [{ lid: '1@lid', pn: A }] }), answer('b'))
		ev.emit('lid-mapping.update', { lid: '1@lid', pn: B })
		finish()
		expect(seen).toEqual([A, B])
	})

	it('sends messages of two types that a listener buffers once each', () => {
		const { ev, add, finish } = open()
		const seen: string[] = []
		ev.on('messaging-history.set', ({ peerDataRequestSessionId }) => {
			if (peerDataRequestSessionId !== 'a') return
			ev.buffer()
			ev.emit('messages.upsert', { messages: [message('1')], type: 'notify' })
			ev.emit('messages.upsert', { messages: [message('2')], type: 'append' })
		})
		ev.on('messages.upsert', ({ messages, type }) => {
			seen.push(messages[0]!.key.id!)
			// goes out at once, so this must not go on
			if (ev.isBuffering()) ev.emit('messages.upsert', { messages: [message('again')], type })
		})
		ev.buffer()
		add(answer('a'), answer('b'))
		finish()
		expect(seen).toEqual(['1', '2'])
	})

	it('sends nothing more when a listener destroys the buffer, and nobody waits forever', async () => {
		const { ev, listen, add, requests } = open()
		listen()
		ev.on('messaging-history.set', () => ev.destroy())
		ev.buffer()
		add(answer('a'))
		const sent = whenEventSent(ev)
		expect(sent).toBeDefined()
		add(answer('b'))
		await sent
		expect(whenEventSent(ev)).toBeUndefined()
		expect(ev.flush()).toBe(false)
		expect(requests()).toEqual(['a'])
	})

	// These two are the same after any flush, without a request too. They are here to notice a change.
	it('leaves a setting beyond the limit of first sync waiting when its chat was sent', () => {
		const { ev, add, finish } = open()
		const chat: ChatUpdate = {}
		ev.on('chats.update', updates => Object.assign(chat, ...updates))
		const { sink } = startFirstSync(ev, 0)
		ev.buffer()
		add(normal({ chats: [{ id: A }] }), answer('a'))
		const conditional: ChatUpdate['conditional'] = ({ historySets }) => (historySets.chats[A] ? true : undefined)
		sink.emit('chats.update', [{ id: A, archived: true, conditional }])
		finish()
		// it should be archived
		expect(chat.archived).toBeUndefined()
	})

	it('adds to the old count when a chat that was sent is marked unread and gets a message', () => {
		const { ev, add, finish } = open()
		let unread = 0
		ev.on('messaging-history.set', ({ chats }) => chats.forEach(({ unreadCount }) => (unread = unreadCount!)))
		ev.on('chats.update', updates => updates.forEach(({ unreadCount }) => (unread += unreadCount!)))
		ev.buffer()
		add(normal({ chats: [{ id: A, unreadCount: 3 }] }), answer('a'))
		ev.emit('chats.update', [{ id: A, unreadCount: -1 }])
		ev.emit('chats.update', [{ id: A, unreadCount: 1 }])
		finish()
		// it should be 1
		expect(unread).toBe(4)
	})
})

/**
 * The same random events every time, with a listener that does more of the same. With `isFlushed`, the app flushes wherever
 * history of another request starts and its first listener starts the buffer again, so the others find it as they would
 * without the flush.
 */
const play = (ev: ReturnType<typeof makeEventBuffer>, seed: number, isFlushed: boolean, hasRequests = true) => {
	const next = (below: number) => {
		seed = (seed * 1103515245 + 12345) & 0x7fffffff
		return Math.floor((seed / 0x80000000) * below)
	}

	const some = <T>(make: () => T) => Array.from({ length: next(3) }, make)
	const jid = () => `${next(4)}@s.whatsapp.net`
	const text = () => ({ ...message(`m${next(8)}`, jid()), messageTimestamp: next(50) })
	const seen: unknown[][] = [[], []]
	const record = (index: number) => ev.process(events => void seen[index]!.push(structuredClone(events)))
	let isBuffering = false
	/** the request of the held history, `undefined` without any */
	let request: string | null | undefined
	const buffer = () => {
		isBuffering = true
		ev.buffer()
	}

	const flush = () => {
		isBuffering = false
		request = undefined
		ev.flush()
	}

	const steps: (() => void)[] = [
		() => {
			const syncType = [undefined, INITIAL_BOOTSTRAP, RECENT, ON_DEMAND, RECENT_CONVERSATIONS_ON_DEMAND][next(5)]
			const id = hasRequests && syncType !== undefined && next(3) ? `request ${next(3)}` : null
			const part = {
				chats: some(() => ({ id: jid(), unreadCount: next(4), endOfHistoryTransferType: next(2) })),
				contacts: some(() => ({ id: jid(), notify: `${next(9)}` })),
				messages: some(text),
				lidPnMappings: some(() => ({ lid: `${next(3)}@lid`, pn: jid() })),
				pastParticipants: some(() => ({ groupJid: '1@g.us', pastParticipants: [{ userJid: jid(), leaveTs: next(3) }] }))
			}
			const isLatest = syncType === ON_DEMAND ? undefined : !next(2)
			const history = { ...part, syncType, progress: next(100), isLatest, peerDataRequestSessionId: id }
			while (isFlushed && syncType !== undefined && isBuffering && request !== undefined && request !== id) {
				isResuming = true
				flush()
			}

			if (syncType !== undefined && isBuffering) request = id
			ev.emit('messaging-history.set', history)
		},
		() => {
			const added = text()
			const id = added.key.remoteJid!
			ev.emit('messages.upsert', { messages: [added], type: next(4) ? 'notify' : 'append' })
			ev.emit('chats.update', [{ id, unreadCount: 1, conversationTimestamp: next(50), messages: [{ message: added }] }])
		},
		() => ev.emit('messages.upsert', { messages: [text()], type: 'notify', requestId: 'resend' }),
		() => ev.emit('chats.update', [{ id: jid(), unreadCount: [0, -1, null][next(3)] }]),
		() => {
			// only the buffer looks at a condition
			if (!isBuffering) return
			const id = jid()
			const isMet = !next(2)
			const conditional: ChatUpdate['conditional'] = ({ historySets, chatUpserts }) =>
				historySets.chats[id] || chatUpserts[id] ? isMet : undefined
			ev.emit('chats.update', [{ id, pinned: next(9), conditional }])
		},
		() => ev.emit('lid-mapping.update', { lid: `${next(3)}@lid`, pn: jid() }),
		() => ev.emit('chats.delete', [jid()]),
		() => ev.emit('chats.clear', { id: jid(), keepStarred: !next(2), messageRange: {} }),
		() => ev.emit('contacts.update', [{ id: jid(), name: `${next(9)}` }]),
		() => ev.emit('messages.update', [{ key: text().key, update: { status: 2 + next(3), starred: !next(2) } }]),
		() => ev.emit('messages.delete', { keys: [text().key] }),
		() => {
			flush()
			if (next(3)) buffer()
		}
	]
	const run = (count: number) => {
		for (let step = 0; step < count; step++) steps[next(3) ? next(steps.length) : 0]!()
	}

	let isResuming = false
	ev.process(() => {
		if (isResuming) buffer()
		isResuming = false
	})
	record(0)
	let left = 6
	ev.process(() => {
		if (left <= 0 || next(3)) return
		left--
		if (next(2)) buffer()
		run(next(8))
		if (!next(20)) {
			ev.destroy()
			isBuffering = false
			request = undefined
		}
	})
	record(1)
	buffer()
	run(30)
	flush()
	flush()
	return seen
}

it('gives an app what it would get if the buffer was flushed wherever other history starts', () => {
	for (let seed = 1; seed <= 500; seed++) {
		const [sent, flushed] = [false, true].map(isFlushed => {
			const { ev } = open()
			const seen = play(ev, seed, isFlushed)
			ev.destroy()
			return seen
		})
		expect(sent).toEqual(flushed)
	}
})
