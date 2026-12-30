import type { RelayEndpoint } from '../host.js'

const RELAY_FINGERPRINT =
	'F9:CA:0C:98:A3:CC:71:D6:42:CE:5A:E2:53:D2:15:20:D3:1B:BA:D8:57:A4:F0:AF:BE:0B:FB:F3:6B:0C:A0:68'

/** WhatsApp Web's relay port. Some relays advertise 3478 but only answer here, others the reverse. */
const WEB_CLIENT_RELAY_PORT = 3480

/**
 * The UDP, passive-relay answer from WAWebVoipRelayConnectionUtils.createAnswerSdp, with the web
 * client port as a second candidate so ICE settles on whichever one the relay answers.
 */
export function buildRelayAnswerSdp(offer: string, { ip, port, iceUfrag, icePwd }: RelayEndpoint): string {
	if (!/^[\da-f:.]+$/i.test(ip) || !Number.isInteger(port) || port < 1 || port > 65535) {
		throw new Error('Invalid relay address')
	}

	if (!/^\S+$/.test(iceUfrag) || !/^\S+$/.test(icePwd)) {
		throw new Error('Invalid relay ICE credentials')
	}

	const ports = port === WEB_CLIENT_RELAY_PORT ? [port] : [port, WEB_CLIENT_RELAY_PORT]

	return offer
		.trimEnd()
		.split(/\r?\n/)
		.filter(line => !/^a=(?:candidate:|end-of-candidates$|ice-options:)/.test(line))
		.map(line => {
			if (line === 'a=setup:actpass') return 'a=setup:passive'
			if (line.startsWith('a=ice-ufrag:')) return `a=ice-ufrag:${iceUfrag}`
			if (line.startsWith('a=ice-pwd:')) return `a=ice-pwd:${icePwd}`
			if (line.startsWith('a=fingerprint:')) return `a=fingerprint:sha-256 ${RELAY_FINGERPRINT}`
			if (line.startsWith('a=max-message-size:')) return 'a=max-message-size:1500'
			return line
		})
		.concat(
			...ports.map(
				(candidatePort, index) =>
					`a=candidate:${index + 2} 1 udp ${2122262783 - index} ${ip} ${candidatePort} typ host generation 0 network-cost 5`
			),
			'a=end-of-candidates',
			''
		)
		.join('\r\n')
}
