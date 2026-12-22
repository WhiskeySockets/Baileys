import { createSocket, type Socket } from 'node:dgram'
import type { RelayDialer } from '../host.js'
import { openRelay, type RelayDialerOptions } from './connection.js'

/**
 * Backlog past which every packet is dropped, as in the data channel dialer. `node:dgram` queues
 * sends that the kernel has not taken yet, and that queue is what `bufferedAmount` reports.
 */
const SHED_ALL_BYTES = 120_000

/**
 * Dials the relay over plain UDP, the way the official Android and iOS apps do: the engine's own
 * packets (its STUN Allocate with the relay token, then SRTP and SRTCP) go to the relay as they are,
 * with no DTLS, SCTP or data channel around them.
 *
 * Use it for sessions whose `<relay>` carries no `<auth_token>`, which is what an Android login
 * receives. The data channel dialers then fall back to the relay token as the ICE ufrag, and the
 * relay never answers that bind. It needs no native dependency. `iceUfrag` and `icePwd` are not
 * used: the credentials travel inside the engine's Allocate.
 */
export function createUdpDialer(options: RelayDialerOptions = {}): RelayDialer {
	return (endpoint, events) => {
		let socket: Socket | undefined
		return openRelay(
			events,
			options,
			async connection => {
				const udp = createSocket(endpoint.ip.includes(':') ? 'udp6' : 'udp4')
				socket = udp
				udp.on('error', error => connection.fail(`Relay socket failed: ${error.message}`))
				udp.on('close', () => connection.close())
				udp.on('message', message =>
					connection.packet(new Uint8Array(message.buffer, message.byteOffset, message.length))
				)
				await new Promise<void>((resolve, reject) => {
					udp.once('error', reject)
					udp.connect(endpoint.port, endpoint.ip, () => {
						udp.off('error', reject)
						resolve()
					})
				})
				if (connection.closed) return

				const stats = { sentPackets: 0, sentBytes: 0, shedAll: 0, maxBacklog: 0 }
				if (options.onSendStats) {
					const onSendStats = options.onSendStats
					const report = setInterval(() => {
						onSendStats({ ...stats })
						Object.assign(stats, { sentPackets: 0, sentBytes: 0, shedAll: 0, maxBacklog: 0 })
					}, 5000)
					report.unref?.()
					udp.once('close', () => clearInterval(report))
				}

				connection.open(
					packet => {
						const backlog = udp.getSendQueueSize()
						if (backlog > stats.maxBacklog) stats.maxBacklog = backlog
						if (backlog > SHED_ALL_BYTES) return void stats.shedAll++
						stats.sentPackets++
						stats.sentBytes += packet.byteLength
						udp.send(packet)
					},
					() => udp.getSendQueueSize()
				)
			},
			() => {
				try {
					socket?.close()
				} catch {}
			}
		)
	}
}
