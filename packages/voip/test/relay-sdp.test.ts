import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildRelayAnswerSdp } from '../src/relay/sdp.ts'

const offer = [
	'v=0',
	'o=- 1234 2 IN IP4 127.0.0.1',
	's=-',
	't=0 0',
	'a=group:BUNDLE 0',
	'a=msid-semantic: WMS',
	'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
	'c=IN IP4 0.0.0.0',
	'a=candidate:1 1 udp 2113937151 192.0.2.1 45678 typ host',
	'a=ice-ufrag:local',
	'a=ice-pwd:localOfferPassword',
	'a=ice-options:trickle',
	'a=fingerprint:sha-256 00:11',
	'a=setup:actpass',
	'a=mid:0',
	'a=sctp-port:5000',
	'a=max-message-size:262144',
	'a=end-of-candidates',
	''
]

const endpoint = {
	ip: '198.51.100.17',
	port: 3480,
	iceUfrag: 'exampleRelayToken==',
	icePwd: 'exampleRelayPasswordAA=='
}

test('rewrites the local offer into the WhatsApp Web UDP relay answer', () => {
	assert.equal(
		buildRelayAnswerSdp(offer.join('\r\n'), endpoint),
		[
			'v=0',
			'o=- 1234 2 IN IP4 127.0.0.1',
			's=-',
			't=0 0',
			'a=group:BUNDLE 0',
			'a=msid-semantic: WMS',
			'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
			'c=IN IP4 0.0.0.0',
			'a=ice-ufrag:exampleRelayToken==',
			'a=ice-pwd:exampleRelayPasswordAA==',
			'a=fingerprint:sha-256 F9:CA:0C:98:A3:CC:71:D6:42:CE:5A:E2:53:D2:15:20:D3:1B:BA:D8:57:A4:F0:AF:BE:0B:FB:F3:6B:0C:A0:68',
			'a=setup:passive',
			'a=mid:0',
			'a=sctp-port:5000',
			'a=max-message-size:1500',
			'a=candidate:2 1 udp 2122262783 198.51.100.17 3480 typ host generation 0 network-cost 5',
			'a=end-of-candidates',
			''
		].join('\r\n')
	)
})

test('preserves the stack’s media ID and SCTP port and uses the supplied IPv6 endpoint', () => {
	const nativeOffer = offer.join('\n').replace('a=mid:0', 'a=mid:data').replace('a=sctp-port:5000', 'a=sctp-port:6000')
	const answer = buildRelayAnswerSdp(nativeOffer, { ...endpoint, ip: '2001:db8::1', port: 3478 })
	assert.ok(answer.includes('a=mid:data\r\na=sctp-port:6000\r\n'))
	assert.ok(answer.includes('a=candidate:2 1 udp 2122262783 2001:db8::1 3478 typ host generation 0 network-cost 5\r\n'))
})

test('offers the web client port as a second candidate when the relay advertises another one', () => {
	const answer = buildRelayAnswerSdp(offer.join('\r\n'), { ...endpoint, port: 3478 })
	assert.ok(
		answer.endsWith(
			[
				'a=candidate:2 1 udp 2122262783 198.51.100.17 3478 typ host generation 0 network-cost 5',
				'a=candidate:3 1 udp 2122262782 198.51.100.17 3480 typ host generation 0 network-cost 5',
				'a=end-of-candidates',
				''
			].join('\r\n')
		)
	)
})

test('rejects line breaks in relay credentials without exposing them in the error', () => {
	assert.throws(() => buildRelayAnswerSdp(offer.join('\r\n'), { ...endpoint, icePwd: 'secret\r\na=setup:active' }), {
		message: 'Invalid relay ICE credentials'
	})
})
