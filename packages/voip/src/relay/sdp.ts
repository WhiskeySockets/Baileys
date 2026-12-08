import type { RelayEndpoint } from '../host.js'

const RELAY_FINGERPRINT =
	'F9:CA:0C:98:A3:CC:71:D6:42:CE:5A:E2:53:D2:15:20:D3:1B:BA:D8:57:A4:F0:AF:BE:0B:FB:F3:6B:0C:A0:68'

/** The UDP, passive-relay answer from WAWebVoipRelayConnectionUtils.createAnswerSdp. */
export function buildRelayAnswerSdp(offer: string, { ip, port, iceUfrag, icePwd }: RelayEndpoint): string {
	if (!/^[\da-f:.]+$/i.test(ip) || !Number.isInteger(port) || port < 1 || port > 65535) {
		throw new Error('Invalid relay address')
	}

	if (!/^\S+$/.test(iceUfrag) || !/^\S+$/.test(icePwd)) {
		throw new Error('Invalid relay ICE credentials')
	}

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
			`a=candidate:2 1 udp 2122262783 ${ip} ${port} typ host generation 0 network-cost 5`,
			'a=end-of-candidates',
			''
		)
		.join('\r\n')
}
