import P from 'pino'
import type { BaileysEventMap, MessageUpsertType } from '../../Types'
import { makeEventBuffer } from '../../Utils/event-buffer'

type Upsert = BaileysEventMap['messages.upsert']

const upsert = (id: string, type: MessageUpsertType = 'notify'): Upsert => ({
	messages: [{ key: { remoteJid: '1@s.whatsapp.net', id, fromMe: false }, message: { conversation: id } }],
	type
})

const keyOf = (id: string) => upsert(id).messages[0]!.key

/** Notes all messages that go out, and calls `react` once for the message with the ID `first` */
const setup = (react: (ev: ReturnType<typeof makeEventBuffer>) => void) => {
	const ev = makeEventBuffer(P({ level: 'silent' }))
	const log: string[] = []
	let hasReacted = false
	ev.on('messages.upsert', ({ messages, type }) => {
		log.push(`${messages.map(({ key }) => key.id).join('+')}/${type}`)
		if (hasReacted || messages[0]!.key.id !== 'first') return
		hasReacted = true
		react(ev)
	})
	ev.on('messages.update', updates => void log.push(`update ${updates.map(({ key }) => key.id).join('+')}`))
	ev.on('messages.delete', () => void log.push('delete'))
	return { ev, log }
}

describe('held messages that go out because a message of another type comes', () => {
	it('go out once when a listener flushes', () => {
		const { ev, log } = setup(ev => ev.flush())
		ev.buffer()
		ev.emit('messages.upsert', upsert('first'))
		ev.emit('messages.upsert', upsert('second', 'append'))
		ev.flush()
		expect(log).toEqual(['first/notify', 'second/append'])
	})

	it.each([
		['the old type', 'notify', ['first/notify', 'inner/notify', 'second/append']],
		['the new type', 'append', ['first/notify', 'inner+second/append']]
	] as const)('do not cost a message of %s that a listener emits', (_, type, expected) => {
		const { ev, log } = setup(ev => ev.emit('messages.upsert', upsert('inner', type)))
		ev.buffer()
		ev.emit('messages.upsert', upsert('first'))
		ev.emit('messages.upsert', upsert('second', 'append'))
		ev.flush()
		expect(log).toEqual(expected)
	})

	it('are followed by what a listener emitted, and that by its later changes', () => {
		const { ev, log } = setup(ev => ev.emit('messages.upsert', upsert('inner')))
		ev.buffer()
		ev.emit('messages.upsert', upsert('first'))
		ev.emit('messages.upsert', upsert('second', 'append'))
		ev.emit('messages.update', [{ key: keyOf('inner'), update: { status: 4 } }])
		ev.emit('messages.delete', { keys: [keyOf('second')] })
		expect(log).toEqual(['first/notify'])
		ev.flush()
		expect(log.splice(0)).toEqual(['first/notify', 'inner/notify', 'update inner', 'delete'])

		ev.buffer()
		ev.flush()
		expect(log).toEqual([])
	})

	it('do not go round in circles when a listener answers every held message', () => {
		const { ev, log } = setup(() => {})
		ev.on('messages.upsert', ({ messages, type }) => {
			if (ev.isBuffering()) ev.emit('messages.upsert', upsert(`re-${messages[0]!.key.id}`, type))
		})
		ev.buffer()
		ev.emit('messages.upsert', upsert('first'))
		ev.emit('messages.upsert', upsert('second', 'append'))
		ev.emit('messages.upsert', upsert('third'))
		ev.flush()
		expect(log).toEqual(['first/notify', 'second/append', 're-first/notify', 're-second/append', 'third/notify'])
	})

	it('are not sent again when a listener throws, as after a flush', () => {
		const { ev, log } = setup(() => {
			throw new Error('listener failed')
		})
		ev.buffer()
		ev.emit('messages.upsert', upsert('first'))
		expect(() => ev.emit('messages.upsert', upsert('second', 'append'))).toThrow('listener failed')
		ev.emit('messages.upsert', upsert('third', 'append'))
		ev.flush()
		expect(log).toEqual(['first/notify', 'third/append'])
	})

	it('leave nothing behind after destroy()', () => {
		const { ev, log } = setup(ev => ev.emit('messages.upsert', upsert('inner')))
		ev.buffer()
		ev.emit('messages.upsert', upsert('first'))
		ev.emit('messages.upsert', upsert('second', 'append'))
		ev.destroy()
		ev.process(() => void log.push('late'))
		ev.buffer()
		ev.flush()
		expect(log).toEqual(['first/notify'])
	})
})
