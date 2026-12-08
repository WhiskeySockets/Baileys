import type { RelayDialer } from '../host.js'
import { openRelay, RELAY_CHANNEL_LABEL, RELAY_CHANNEL_OPTIONS, type RelayDialerOptions } from './connection.js'
import { buildRelayAnswerSdp } from './sdp.js'

export function createBrowserDatachannelDialer(options: RelayDialerOptions = {}): RelayDialer {
	return (endpoint, events) => {
		let peer: RTCPeerConnection | undefined
		return openRelay(
			events,
			options,
			async connection => {
				if (typeof RTCPeerConnection === 'undefined') {
					connection.fail('RTCPeerConnection is unavailable in this environment')
					return
				}

				const pc = new RTCPeerConnection()
				peer = pc
				pc.onconnectionstatechange = () => {
					if (pc.connectionState === 'failed') connection.fail('Relay peer connection failed')
					if (pc.connectionState === 'closed') connection.close()
				}
				pc.oniceconnectionstatechange = () => {
					if (pc.iceConnectionState === 'failed') connection.fail('Relay ICE connection failed')
				}

				const channel = pc.createDataChannel(RELAY_CHANNEL_LABEL, { ...RELAY_CHANNEL_OPTIONS, ordered: false })
				channel.binaryType = 'arraybuffer'
				channel.onopen = () => {
					connection.open(packet => {
						if (channel.readyState !== 'open') return
						const bytes =
							packet.buffer instanceof ArrayBuffer
								? new Uint8Array(packet.buffer, packet.byteOffset, packet.byteLength)
								: Uint8Array.from(packet)
						try {
							channel.send(bytes)
						} catch (error) {
							if (channel.readyState === 'open') throw error
						}
					}, () => channel.bufferedAmount)
				}
				channel.onclose = connection.close
				channel.onerror = () => connection.fail('Relay data channel failed')
				channel.onmessage = ({ data }) => {
					if (data instanceof ArrayBuffer) connection.packet(new Uint8Array(data))
				}

				const offer = await pc.createOffer()
				if (connection.closed) return
				if (!offer.sdp) throw new Error('Missing relay offer SDP')
				await pc.setLocalDescription(offer)
				if (connection.closed) return
				await pc.setRemoteDescription({ type: 'answer', sdp: buildRelayAnswerSdp(offer.sdp, endpoint) })
			},
			() => peer?.close()
		)
	}
}
