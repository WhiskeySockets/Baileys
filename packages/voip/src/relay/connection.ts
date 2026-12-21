import type { RelayChannel, RelayEvents } from '../host.js'

export interface RelayDialerOptions {
	/** Time to open the channel in milliseconds. Defaults to 10 seconds. */
	timeoutMs?: number
	/** Called every 5 seconds while a relay channel is open, with what it sent and shed since the last call. */
	onSendStats?: (stats: RelaySendStats) => void
}

/** Outbound counters for one relay channel over one reporting interval. */
export interface RelaySendStats {
	sentPackets: number
	sentBytes: number
	/** Packets dropped because the backlog passed the hard limit. */
	shedAll: number
	/** Largest backlog seen, in bytes. */
	maxBacklog: number
}

export const RELAY_CHANNEL_LABEL = 'pre-negotiated'
export const RELAY_CHANNEL_OPTIONS = { negotiated: true, id: 0, maxRetransmits: 0 }

interface RelayConnection {
	readonly closed: boolean
	open(send: RelayChannel['send'], bufferedAmount?: () => number): void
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
			open(send, bufferedAmount) {
				if (closed || opened) return
				opened = true
				clearTimeout(timer)
				resolve({
					send(packet) {
						if (!closed) send(packet)
					},
					close: () => finish(),
					bufferedAmount: () => (closed || !bufferedAmount ? 0 : bufferedAmount())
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
