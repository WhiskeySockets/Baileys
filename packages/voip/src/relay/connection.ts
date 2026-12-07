import type { RelayChannel, RelayEvents } from '../host.js'

export interface RelayDialerOptions {
	/** Time to open the channel in milliseconds. Defaults to 10 seconds. */
	timeoutMs?: number
}

export const RELAY_CHANNEL_LABEL = 'pre-negotiated'
export const RELAY_CHANNEL_OPTIONS = { negotiated: true, id: 0, maxRetransmits: 0 }

interface RelayConnection {
	readonly closed: boolean
	open(send: RelayChannel['send']): void
	packet(packet: Uint8Array): void
	fail(reason: string): void
	close(): void
}

export function openRelay(
	events: RelayEvents,
	{ timeoutMs = 10_000 }: RelayDialerOptions,
	start: (connection: RelayConnection) => Promise<void>,
	cleanup: () => void
): Promise<RelayChannel> {
	return new Promise((resolve, reject) => {
		let closed = false
		let opened = false

		const finish = (reason?: string) => {
			if (closed) return
			closed = true
			clearTimeout(timer)
			if (!opened) reject(new Error(reason ?? 'Relay channel closed before opening'))
			try {
				cleanup()
			} finally {
				events.onClose(reason)
			}
		}

		const timer = setTimeout(() => finish('Timed out opening the relay channel'), timeoutMs)
		const connection: RelayConnection = {
			get closed() {
				return closed
			},
			open(send) {
				if (closed || opened) return
				opened = true
				clearTimeout(timer)
				resolve({
					send(packet) {
						if (!closed) send(packet)
					},
					close: () => finish()
				})
			},
			packet(packet) {
				if (!closed) events.onPacket(packet)
			},
			fail: finish,
			close: () => finish()
		}

		void start(connection).catch(() => finish('Could not negotiate the relay connection'))
	})
}
