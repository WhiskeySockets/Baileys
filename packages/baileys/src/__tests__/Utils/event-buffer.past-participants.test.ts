import type { BaileysEventMap, BufferedEventData } from '../../Types'
import { makeEventBuffer } from '../../Utils/event-buffer'
import type { ILogger } from '../../Utils/logger'

const logger = {
	level: 'silent',
	child: () => logger,
	trace: () => {},
	debug: () => {},
	info: () => {},
	warn: () => {},
	error: () => {}
} as unknown as ILogger

describe('event-buffer: past participants across history chunks', () => {
	type PastParticipants = NonNullable<BaileysEventMap['messaging-history.set']['pastParticipants']>
	const chunkOf = (pastParticipants: PastParticipants): BaileysEventMap['messaging-history.set'] => ({
		chats: [],
		contacts: [],
		messages: [],
		pastParticipants
	})
	const personOf = (user: number) => ({ userJid: `${user}@lid`, leaveReason: 1, leaveTs: 1700000000 })

	/** What is sent after these chunks. */
	const merge = (chunks: PastParticipants[]) => {
		const ev = makeEventBuffer(logger)
		let received: PastParticipants | null | undefined
		ev.on('messaging-history.set', data => {
			received = data.pastParticipants
		})
		ev.buffer()
		for (const chunk of chunks) ev.emit('messaging-history.set', chunkOf(chunk))
		ev.flush()
		ev.destroy()
		return received
	}

	it('lists each group and person once, in the order they came, without changing the chunks', () => {
		const chunks: PastParticipants[] = [
			[{ groupJid: 'a@g.us', pastParticipants: [personOf(1)] }, { groupJid: 'b@g.us' }],
			[{ groupJid: 'c@g.us', pastParticipants: [personOf(1)] }],
			[
				{ groupJid: 'b@g.us', pastParticipants: [personOf(3)] },
				{ groupJid: 'a@g.us', pastParticipants: [personOf(2), personOf(1)] }
			],
			[{ groupJid: 'a@g.us', pastParticipants: [personOf(2), { ...personOf(1), leaveTs: 1700000001 }] }]
		]
		const before = structuredClone(chunks)
		expect(merge(chunks)).toEqual([
			{ groupJid: 'a@g.us', pastParticipants: [personOf(1), personOf(2), { ...personOf(1), leaveTs: 1700000001 }] },
			{ groupJid: 'b@g.us', pastParticipants: [personOf(3)] },
			{ groupJid: 'c@g.us', pastParticipants: [personOf(1)] }
		])
		expect(chunks).toEqual(before)
	})

	it('lists an entry without a group once', () => {
		const nameless = { pastParticipants: [personOf(1)] }
		const named = { groupJid: 'a@g.us', pastParticipants: [personOf(1)] }
		expect(merge([[nameless], [named, nameless], [{ ...nameless }]])).toEqual([nameless, named])
	})

	it('does not look at everything that is held for each new chunk', () => {
		const countVisits = (held: number) => {
			const ev = makeEventBuffer(logger)
			let visits = 0
			const watched = (user: number) => ({
				...personOf(user),
				get userJid() {
					visits++
					return `${user}@lid`
				}
			})
			const people = Array.from({ length: held }, (_, i) => watched(i))
			ev.buffer()
			ev.emit('messaging-history.set', chunkOf([{ groupJid: 'a@g.us', pastParticipants: people }]))
			ev.emit(
				'messaging-history.set',
				chunkOf(people.map((_, i) => ({ groupJid: `${i}@g.us`, pastParticipants: [personOf(i)] })))
			)
			ev.emit('messaging-history.set', chunkOf([{ groupJid: 'a@g.us', pastParticipants: [personOf(-1)] }]))

			// the condition of a chat update gets the data of the buffer itself
			const watchHeldGroups = ({ historySets }: BufferedEventData) => {
				expect(historySets.pastParticipants).toHaveLength(held + 1)
				const groups: PastParticipants = historySets.pastParticipants!
				historySets.pastParticipants = new Proxy(groups, {
					get: (target, key, receiver) => {
						visits++
						return Reflect.get(target, key, receiver)
					}
				})
				return true
			}

			ev.emit('chats.update', [{ id: '1@s.whatsapp.net', conditional: watchHeldGroups }])
			visits = 0
			ev.emit(
				'messaging-history.set',
				chunkOf([
					{ groupJid: 'a@g.us', pastParticipants: [personOf(-2)] },
					{ groupJid: 'new@g.us', pastParticipants: [personOf(-2)] }
				])
			)
			const counted = visits
			ev.destroy()
			return counted
		}

		expect(countVisits(1)).toBeGreaterThan(0)
		expect(countVisits(1000)).toBe(countVisits(1))
	})
})
