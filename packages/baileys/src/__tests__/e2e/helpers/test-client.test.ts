import { Boom } from '@hapi/boom'
import { type BaileysEventMap, DisconnectReason, proto } from '../../../index'
import { makeEventBuffer } from '../../../Utils/event-buffer'
import type { ILogger } from '../../../Utils/logger'
import { LOGIN_SYNC_TYPES, trackInitialSync } from './test-client'

const makeTestLogger = (): ILogger =>
	({
		level: 'silent',
		child: () => makeTestLogger(),
		trace: () => {},
		debug: () => {},
		info: () => {},
		warn: () => {},
		error: () => {},
		fatal: () => {}
	}) as unknown as ILogger

type HistorySyncType = BaileysEventMap['messaging-history.set']['syncType']

const emitHistorySet = (ev: ReturnType<typeof makeEventBuffer>, syncType: HistorySyncType) => {
	ev.emit('messaging-history.set', { chats: [], contacts: [], messages: [], syncType })
}

const emitAllLoginTypes = (ev: ReturnType<typeof makeEventBuffer>) => {
	for (const syncType of LOGIN_SYNC_TYPES) {
		emitHistorySet(ev, syncType)
	}
}

const flushMicrotasks = async () => {
	for (let i = 0; i < 3; i++) {
		await Promise.resolve()
	}
}

const trackSettlement = (promise: Promise<void>) => {
	const state = { settled: false }
	void promise.then(
		() => {
			state.settled = true
		},
		() => {
			state.settled = true
		}
	)

	return state
}

describe('trackInitialSync', () => {
	it('resolves only after every login sync type has been seen, in any order', async () => {
		const ev = makeEventBuffer(makeTestLogger())
		const wait = trackInitialSync({ ev })
		const settlement = trackSettlement(wait.promise)

		emitHistorySet(ev, null)
		emitHistorySet(ev, proto.HistorySync.HistorySyncType.INITIAL_STATUS_V3)
		emitHistorySet(ev, LOGIN_SYNC_TYPES[0])
		emitHistorySet(ev, LOGIN_SYNC_TYPES[0])
		for (const syncType of LOGIN_SYNC_TYPES.slice(1, -1)) {
			emitHistorySet(ev, syncType)
		}

		await flushMicrotasks()
		expect(settlement.settled).toBe(false)

		emitHistorySet(ev, LOGIN_SYNC_TYPES.at(-1))
		await wait.promise
		expect(settlement.settled).toBe(true)
	})

	it('rejects when the socket logs out before the sync completes', async () => {
		const ev = makeEventBuffer(makeTestLogger())
		const wait = trackInitialSync({ ev })

		ev.emit('connection.update', {
			connection: 'close',
			lastDisconnect: {
				error: new Boom('Logged out', { statusCode: DisconnectReason.loggedOut }),
				date: new Date()
			}
		})

		await expect(wait.promise).rejects.toThrow('Connection closed before the initial sync completed (loggedOut)')
	})

	it('rejects when the socket closes for a transient reason before the sync completes', async () => {
		const ev = makeEventBuffer(makeTestLogger())
		const wait = trackInitialSync({ ev })

		ev.emit('connection.update', {
			connection: 'close',
			lastDisconnect: {
				error: new Boom('Restart', { statusCode: DisconnectReason.restartRequired }),
				date: new Date()
			}
		})

		await expect(wait.promise).rejects.toThrow('Connection closed before the initial sync completed (restartRequired)')

		emitAllLoginTypes(ev)
		await expect(wait.promise).rejects.toThrow('Connection closed before the initial sync completed (restartRequired)')
	})

	it('rejects with the error message when the close has no disconnect reason', async () => {
		const ev = makeEventBuffer(makeTestLogger())
		const wait = trackInitialSync({ ev })

		ev.emit('connection.update', {
			connection: 'close',
			lastDisconnect: { error: new Error('transport lost'), date: new Date() }
		})

		await expect(wait.promise).rejects.toThrow('Connection closed before the initial sync completed (transport lost)')
	})

	it('cleanup makes later events inert', async () => {
		const ev = makeEventBuffer(makeTestLogger())
		const wait = trackInitialSync({ ev })
		const settlement = trackSettlement(wait.promise)

		wait.cleanup()
		emitAllLoginTypes(ev)
		ev.emit('connection.update', {
			connection: 'close',
			lastDisconnect: {
				error: new Boom('Logged out', { statusCode: DisconnectReason.loggedOut }),
				date: new Date()
			}
		})
		await flushMicrotasks()
		expect(settlement.settled).toBe(false)
	})
})
