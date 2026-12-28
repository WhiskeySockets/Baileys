import P from 'pino'
import type { BaileysEventMap, MessageUpsertType } from '../../Types'
import { makeEventBuffer } from '../../Utils/event-buffer'

type Upsert = BaileysEventMap['messages.upsert']
type Emitter = ReturnType<typeof makeEventBuffer>

const upsert = (id: string, type: MessageUpsertType = 'notify', text = id): Upsert => ({
	messages: [{ key: { remoteJid: '1@s.whatsapp.net', id, fromMe: false }, message: { conversation: text } }],
	type
})

const keyOf = (id: string) => upsert(id).messages[0]!.key

/** Notes what goes out, and calls `react` for each delivery that has the message `first`, with how many there were */
const setup = (react: (ev: Emitter, delivery: number) => void) => {
	const ev = makeEventBuffer(P({ level: 'silent' }))
	const log: string[] = []
	let deliveries = 0
	ev.on('messages.upsert', ({ messages, type }) => {
		log.push(`${messages.map(({ message }) => message?.conversation).join('+')}/${type}`)
		if (messages[0]!.key.id === 'first') react(ev, ++deliveries)
	})
	ev.on('messages.update', updates => void log.push(`update ${updates.map(({ key }) => key.id).join('+')}`))
	ev.on('messages.delete', () => void log.push('delete'))
	ev.on('chats.update', () => void log.push('chat'))
	ev.buffer()
	ev.emit('messages.upsert', upsert('first'))
	return { ev, log }
}

describe('held messages that go out because a message of another type comes', () => {
	it('go out once when a listener flushes', () => {
		const { ev, log } = setup(ev => ev.flush())
		ev.emit('chats.update', [{ id: '1@s.whatsapp.net' }])
		ev.emit('messages.upsert', upsert('second', 'append'))
		ev.flush()
		expect(log).toEqual(['first/notify', 'chat', 'second/append'])
	})

	it.each(['notify', 'append'] as const)('do not cost a message (%s) that a listener emits', type => {
		const { ev, log } = setup(ev => ev.emit('messages.upsert', upsert('inner', type)))
		ev.emit('messages.upsert', upsert('second', 'append'))
		expect(log).toEqual(['first/notify', `inner/${type}`])
		ev.flush()
		expect(log).toEqual(['first/notify', `inner/${type}`, 'second/append'])
	})

	it('do not go round in circles when a listener answers each message that comes while events are held', () => {
		const { ev, log } = setup(() => {})
		ev.on('messages.upsert', ({ type }) => {
			if (ev.isBuffering()) ev.emit('messages.upsert', upsert('answer', type))
		})
		ev.emit('messages.upsert', upsert('second', 'append'))
		expect(ev.isBuffering()).toBe(true)
		ev.flush()
		expect(log).toEqual(['first/notify', 'second/append'])
	})

	it('are followed by later changes of what a listener emitted', () => {
		const { ev, log } = setup(ev => ev.emit('messages.upsert', upsert('inner')))
		ev.emit('messages.upsert', upsert('second', 'append'))
		ev.emit('messages.update', [{ key: keyOf('inner'), update: { status: 4 } }])
		ev.emit('messages.delete', { keys: [keyOf('second')] })
		ev.flush()
		expect(log).toEqual(['first/notify', 'inner/notify', 'update inner', 'delete'])
	})

	it('let no older copy of a message come after a newer one', () => {
		const { ev, log } = setup(ev => ev.emit('messages.upsert', upsert('inner', 'notify', 'old')))
		ev.emit('messages.upsert', upsert('second', 'append'))
		ev.emit('messages.upsert', upsert('inner', 'append', 'new'))
		ev.emit('messages.upsert', upsert('third'))
		ev.flush()
		expect(log).toEqual(['first/notify', 'old/notify', 'second+new/append', 'third/notify'])
	})

	it('let no placeholder come after its recovered message', () => {
		const { ev, log } = setup(ev => ev.emit('messages.upsert', upsert('inner', 'notify', 'placeholder')))
		ev.emit('messages.upsert', upsert('second', 'append'))
		ev.emit('messages.upsert', { ...upsert('inner', 'notify', 'recovered'), requestId: 'request' })
		ev.flush()
		expect(log).toEqual(['first/notify', 'placeholder/notify', 'recovered/notify', 'second/append'])
	})

	it('do not put their status on the same message when a listener emits it again', () => {
		const again = upsert('first', 'notify', 'again')
		again.messages[0]!.status = 4
		const { ev, log } = setup((ev, delivery) => {
			if (delivery === 1) ev.emit('messages.upsert', again)
		})
		ev.emit('messages.update', [{ key: keyOf('first'), update: { status: 3 } }])
		ev.emit('messages.upsert', upsert('second', 'append'))
		expect(log).toEqual(['first/notify', 'again/notify'])
		expect(again.messages[0]!.status).toBe(4)
	})

	it('lose nothing when a listener throws on a message that another one emitted', () => {
		const { ev, log } = setup(ev => ev.emit('messages.upsert', upsert('inner')))
		const seenByOther: unknown[] = []
		ev.on('messages.upsert', ({ messages }) => {
			if (messages[0]!.key.id === 'inner') throw new Error('listener failed')
			seenByOther.push(messages[0]!.key.id)
		})
		ev.emit('chats.update', [{ id: '1@s.whatsapp.net' }])
		ev.emit('messages.upsert', upsert('second', 'append'))
		ev.flush()
		expect(log).toEqual(['first/notify', 'inner/notify', 'chat', 'second/append'])
		expect(seenByOther).toEqual(['first', 'second'])
	})

	it('do not change that an error for a recovered message reaches whoever emits it', () => {
		const recovered = { ...upsert('recovered'), requestId: 'request' }
		const errors: unknown[] = []
		const emitRecovered = (ev: Emitter) => {
			try {
				ev.emit('messages.upsert', recovered)
			} catch (error) {
				errors.push(error)
			}
		}

		const { ev } = setup(emitRecovered)
		const failure = new Error('listener failed')
		ev.on('messages.upsert', ({ requestId }) => {
			if (requestId) throw failure
		})
		emitRecovered(ev)
		ev.emit('messages.upsert', upsert('second', 'append'))
		expect(errors).toEqual([failure, failure])
	})

	it.each(['throws', 'flushes and throws', 'emits another and throws'])(
		'reach the other listeners once and at once when one %s',
		what => {
			const { ev, log } = setup(ev => {
				if (what.startsWith('flushes')) ev.flush()
				if (what.startsWith('emits')) ev.emit('messages.upsert', upsert('inner'))
				throw new Error('listener failed')
			})
			const seenByOther: unknown[] = []
			ev.on('messages.upsert', ({ messages }) => void seenByOther.push(...messages.map(({ key }) => key.id)))
			ev.emit('messages.upsert', upsert('second', 'append'))
			const inner = what.startsWith('emits') ? ['inner'] : []
			ev.flush()
			expect(log).toEqual(['first', ...inner].map(id => `${id}/notify`).concat('second/append'))
			// what a listener emits itself comes before the message it got, as always
			expect(seenByOther).toEqual([...inner, 'first', 'second'])
		}
	)
})
