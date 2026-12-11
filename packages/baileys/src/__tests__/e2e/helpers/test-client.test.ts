import { Boom } from '@hapi/boom'
import { DisconnectReason, proto } from '../../../index'
import { type Socket, trackInitialSync } from './test-client'

type Handler = (data: unknown) => void

class FakeEv {
	private handlers = new Map<string, Set<Handler>>()

	on = (event: string, handler: Handler) => {
		const set = this.handlers.get(event) ?? new Set<Handler>()
		set.add(handler)
		this.handlers.set(event, set)
	}

	off = (event: string, handler: Handler) => {
		this.handlers.get(event)?.delete(handler)
	}

	emit = (event: string, data: unknown) => {
		for (const handler of [...(this.handlers.get(event) ?? [])]) {
			handler(data)
		}
	}

	listenerCount = (event: string) => this.handlers.get(event)?.size ?? 0
}

const makeSock = () => {
	const ev = new FakeEv()
	const sock = { ev } as unknown as Socket

	return { sock, ev }
}

const flushMicrotasks = async () => {
	for (let i = 0; i < 3; i++) {
		await Promise.resolve()
	}
}

const ALL_LOGIN_SYNC_TYPES = [
	proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP,
	proto.HistorySync.HistorySyncType.RECENT,
	proto.HistorySync.HistorySyncType.PUSH_NAME,
	proto.HistorySync.HistorySyncType.NON_BLOCKING_DATA
]

describe('trackInitialSync', () => {
	it('resolves only after every login sync type has been seen, in any order', async () => {
		const { sock, ev } = makeSock()
		const wait = trackInitialSync(sock)

		let resolved = false
		void wait.promise.then(() => {
			resolved = true
		})

		ev.emit('messaging-history.set', { syncType: null })
		ev.emit('messaging-history.set', { syncType: proto.HistorySync.HistorySyncType.INITIAL_STATUS_V3 })
		ev.emit('messaging-history.set', { syncType: proto.HistorySync.HistorySyncType.NON_BLOCKING_DATA })
		ev.emit('messaging-history.set', { syncType: proto.HistorySync.HistorySyncType.NON_BLOCKING_DATA })
		ev.emit('messaging-history.set', { syncType: proto.HistorySync.HistorySyncType.RECENT })
		await flushMicrotasks()
		expect(resolved).toBe(false)

		for (const syncType of ALL_LOGIN_SYNC_TYPES) {
			ev.emit('messaging-history.set', { syncType })
		}

		await wait.promise
		expect(resolved).toBe(true)
		expect(ev.listenerCount('messaging-history.set')).toBe(0)
		expect(ev.listenerCount('connection.update')).toBe(0)
	})

	it('rejects when the socket logs out before the sync completes', async () => {
		const { sock, ev } = makeSock()
		const wait = trackInitialSync(sock)

		ev.emit('connection.update', {
			connection: 'close',
			lastDisconnect: { error: new Boom('Logged out', { statusCode: DisconnectReason.loggedOut }) }
		})

		await expect(wait.promise).rejects.toThrow('Logged out before the initial sync completed')
		expect(ev.listenerCount('messaging-history.set')).toBe(0)
		expect(ev.listenerCount('connection.update')).toBe(0)
	})

	it('ignores transient closes and stays registered for the reconnect', async () => {
		const { sock, ev } = makeSock()
		const wait = trackInitialSync(sock)

		let settled = false
		void wait.promise.then(
			() => {
				settled = true
			},
			() => {
				settled = true
			}
		)

		ev.emit('connection.update', {
			connection: 'close',
			lastDisconnect: { error: new Boom('Restart', { statusCode: DisconnectReason.restartRequired }) }
		})
		await flushMicrotasks()
		expect(settled).toBe(false)

		for (const syncType of ALL_LOGIN_SYNC_TYPES) {
			ev.emit('messaging-history.set', { syncType })
		}

		await wait.promise
		expect(settled).toBe(true)
	})

	it('cleanup removes the listeners and later events stay inert', async () => {
		const { sock, ev } = makeSock()
		const wait = trackInitialSync(sock)

		let settled = false
		void wait.promise.then(
			() => {
				settled = true
			},
			() => {
				settled = true
			}
		)

		wait.cleanup()
		expect(ev.listenerCount('messaging-history.set')).toBe(0)
		expect(ev.listenerCount('connection.update')).toBe(0)

		for (const syncType of ALL_LOGIN_SYNC_TYPES) {
			ev.emit('messaging-history.set', { syncType })
		}

		ev.emit('connection.update', {
			connection: 'close',
			lastDisconnect: { error: new Boom('Logged out', { statusCode: DisconnectReason.loggedOut }) }
		})
		await flushMicrotasks()
		expect(settled).toBe(false)
	})
})
