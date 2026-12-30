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

	it('sends what listeners add after the history that is new', () => {
		const { ev, listen, add, requests, finish } = open()
		listen()
		ev.process(events => {
			if (events['messaging-history.set']?.peerDataRequestSessionId !== 'a') return
			ev.buffer()
			add(answer('c'))
			expect(ev.flush()).toBe(true)
		})
		ev.buffer()
		add(answer('a'), answer('b'))
		finish()
		expect(requests()).toEqual(['a', 'b', 'c'])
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

	it('drops the new history when a listener destroys the buffer, and nobody waits forever', async () => {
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
 * The same random events every time. With `isFlushed`, the app flushes wherever history of another request starts.
 * A listener does more of the same when it gets the last of these events, for the app that flushes after the new history.
 */
const play = (ev: ReturnType<typeof makeEventBuffer>, seed: number, isFlushed: boolean, hasRequests = true) => {
	const next = (below: number) => {
		seed = (seed * 1103515245 + 12345) & 0x7fffffff
		return Math.floor((seed / 0x80000000) * below)
	}

	const some = <T>(make: () => T) => Array.from({ length: next(3) }, make)
	const jid = () => `${next(4)}@s.whatsapp.net`
	const text = () => ({ ...message(`m${next(8)}`, jid()), messageTimestamp: next(50) })
	const seen: unknown[] = []
	const stop = ev.process(events => void seen.push(structuredClone(events)))
	/** the request of the held history, `undefined` without any */
	let request: string | null | undefined
	let isAtBorder = false
	let isListenerDue = false
	const end = () => ev.emit('chats.clear', { id: 'end', keepStarred: false, messageRange: {} })
	const steps: (() => void)[] = [
		() => {
			const syncType = [undefined, INITIAL_BOOTSTRAP, RECENT, ON_DEMAND, RECENT_CONVERSATIONS_ON_DEMAND][next(5)]
			const id = hasRequests && syncType !== undefined && next(3) ? `request ${next(3)}` : null
			const isBorder = syncType !== undefined && ev.isBuffering() && request !== undefined && id !== request
			if (syncType !== undefined && ev.isBuffering()) request = id
			if (isBorder) end()
			if (isBorder && isFlushed) {
				isAtBorder = true
				ev.flush()
				isAtBorder = false
				ev.buffer()
			}

			const part = {
				chats: some(() => ({ id: jid(), unreadCount: next(4), endOfHistoryTransferType: next(2) })),
				contacts: some(() => ({ id: jid(), notify: `${next(9)}` })),
				messages: some(text),
				lidPnMappings: some(() => ({ lid: `${next(3)}@lid`, pn: jid() })),
				pastParticipants: some(() => ({ groupJid: '1@g.us', pastParticipants: [{ userJid: jid(), leaveTs: next(3) }] }))
			}
			const isLatest = syncType === ON_DEMAND ? undefined : !next(2)
			ev.emit('messaging-history.set', {
				...part,
				syncType,
				progress: next(100),
				isLatest,
				peerDataRequestSessionId: id
			})
			if (isListenerDue) listener()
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
			if (!ev.isBuffering()) return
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
			request = undefined
			ev.flush()
			if (next(3)) ev.buffer()
		}
	]
	const run = (count: number) => {
		for (let step = 0; step < count; step++) steps[next(3) ? next(steps.length) : 0]!()
	}

	let left = 4
	const listener = () => {
		isListenerDue = false
		if (left-- <= 0) return
		if (next(2)) ev.buffer()
		run(10)
	}

	const stopListener = ev.process(events => {
		if (events['chats.clear']?.id !== 'end') return
		if (isAtBorder) isListenerDue = true
		else listener()
	})
	ev.buffer()
	run(30)
	end()
	request = undefined
	ev.flush()
	request = undefined
	ev.flush()
	stop()
	stopListener()
	return seen
}

it('gives an app what it would get if the buffer was flushed wherever other history starts', () => {
	for (let seed = 1; seed <= 500; seed++) {
		const [queued, flushed] = [false, true].map(isFlushed => {
			const { ev } = open()
			const seen = play(ev, seed, isFlushed)
			ev.destroy()
			return seen
		})
		expect(queued).toEqual(flushed)
	}
})

it('never sends an event before what was closed when it came, whatever listeners do', () => {
	for (let seed = 1; seed <= 500; seed++) {
		const { ev, add } = open()
		let random = seed
		const next = (below: number) => {
			random = (random * 1103515245 + 12345) & 0x7fffffff
			return Math.floor((random / 0x80000000) * below)
		}

		const seen: string[] = []
		/** what has to be there before each event */
		const before: string[][] = []
		let closed: string[] = []
		let held: string[] = []
		let request = ''
		const close = () => {
			closed = [...closed, ...held]
			held = []
			request = ''
		}

		const steps = [
			() => {
				const id = `${next(3)}`
				if (ev.isBuffering()) {
					if (request && id !== request) close()
					request = id
				}

				const name = `${before.push(closed) - 1}`
				if (ev.isBuffering()) held.push(name)
				else closed = [...closed, name]
				add(answer(id, { contacts: [{ id: name }] }))
			},
			() => {
				const pn = `${before.push(closed) - 1}`
				closed = [...closed, pn]
				ev.emit('lid-mapping.update', { lid: '1@lid', pn })
			},
			() => {
				const id = `${before.push(closed) - 1}`
				closed = [...closed, id]
				ev.emit('messages.upsert', { messages: [message(id)], type: 'notify', requestId: 'resend' })
			},
			() => ev.buffer(),
			() => {
				close()
				ev.flush()
			}
		]
		const run = (count: number) => {
			for (let step = 0; step < count; step++) steps[next(2) ? next(steps.length) : 0]!()
		}

		ev.process(events => {
			events['messaging-history.set']?.contacts.forEach(({ id }) => seen.push(id))
			if (events['lid-mapping.update']) seen.push(events['lid-mapping.update'].pn)
			events['messages.upsert']?.messages.forEach(({ key }) => seen.push(key.id!))
		})
		let left = 8
		ev.process(() => {
			if (left > 0 && next(2)) {
				left--
				run(next(5))
			}
		})
		ev.buffer()
		run(20)
		left = 0
		close()
		ev.flush()
		ev.destroy()
		expect([...seen].sort()).toEqual(before.map((_, name) => `${name}`).sort())
		const isLate = seen.some((name, index) => before[+name]!.some(earlier => seen.indexOf(earlier) > index))
		expect([seed, isLate]).toEqual([seed, false])
	}
})
