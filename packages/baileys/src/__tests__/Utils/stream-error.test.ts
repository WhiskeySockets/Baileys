import { DisconnectReason } from '../../Types'
import { getErrorCodeFromStreamError } from '../../Utils/generics'
import { defaultReconnectPolicy } from '../../Utils/reconnect'
import type { BinaryNode } from '../../WABinary'

const streamError = (attrs: Record<string, string>, child?: BinaryNode): BinaryNode => ({
	tag: 'stream:error',
	attrs,
	content: child ? [child] : undefined
})

const child = (tag: string, attrs: Record<string, string> = {}): BinaryNode => ({ tag, attrs })

// Mapping follows WhatsApp Web's WAWebHandleStreamError: a <conflict> child is read first
// ("replaced" vs any other type, which WA Web treats as device_removed), then the code attribute,
// then the remaining children (<ack>, <xml-not-well-formed>, anything else), which only close the socket.
describe('getErrorCodeFromStreamError', () => {
	it.each<[string, BinaryNode, number, string]>([
		['conflict replaced', streamError({}, child('conflict', { type: 'replaced' })), 440, 'conflict'],
		[
			'conflict device_removed without code',
			streamError({}, child('conflict', { type: 'device_removed' })),
			401,
			'conflict'
		],
		[
			'conflict with another type without code',
			streamError({}, child('conflict', { type: 'something_new' })),
			401,
			'conflict'
		],
		['conflict without a type', streamError({}, child('conflict')), 401, 'conflict'],
		[
			'code 401 with conflict device_removed',
			streamError({ code: '401' }, child('conflict', { type: 'device_removed' })),
			401,
			'conflict'
		],
		[
			'code 500 with conflict device_removed',
			streamError({ code: '500' }, child('conflict', { type: 'device_removed' })),
			401,
			'conflict'
		],
		[
			'code 500 with conflict replaced',
			streamError({ code: '500' }, child('conflict', { type: 'replaced' })),
			440,
			'conflict'
		],
		['ack without code', streamError({}, child('ack', { id: 'abc' })), 408, 'ack'],
		['xml-not-well-formed without code', streamError({}, child('xml-not-well-formed')), 408, 'xml-not-well-formed'],
		['unknown child without code', streamError({}, child('see-other-host')), 408, 'see-other-host'],
		['no child and no code', streamError({}), 408, 'unknown'],
		['code 516', streamError({ code: '516' }), 401, 'unknown'],
		['code 515', streamError({ code: '515' }), 515, 'restart required'],
		['code 500', streamError({ code: '500' }), 500, 'unknown'],
		['code 503', streamError({ code: '503' }), 503, 'unknown'],
		['code 401 alone', streamError({ code: '401' }), 401, 'unknown'],
		['code 403', streamError({ code: '403' }), 403, 'unknown'],
		['code 440', streamError({ code: '440' }), 440, 'unknown'],
		['code 500 with ack child', streamError({ code: '500' }, child('ack')), 500, 'ack'],
		[
			'code 500 with conflict replaced after another child',
			{ tag: 'stream:error', attrs: { code: '500' }, content: [child('ack'), child('conflict', { type: 'replaced' })] },
			440,
			'conflict'
		],
		[
			'conflict device_removed after another child',
			{ tag: 'stream:error', attrs: {}, content: [child('ack'), child('conflict', { type: 'device_removed' })] },
			401,
			'conflict'
		]
	])('%s', (_, node, statusCode, reason) => {
		expect(getErrorCodeFromStreamError(node)).toEqual({ statusCode, reason })
	})
})

describe('defaultReconnectPolicy with stream error codes', () => {
	const policy = (node: BinaryNode) =>
		defaultReconnectPolicy({
			error: undefined,
			statusCode: getErrorCodeFromStreamError(node).statusCode,
			initiatedBy: 'server',
			attempt: 1,
			isLoggedIn: true
		})

	it('reconnects after a stream error without a code', () => {
		expect(policy(streamError({}, child('ack')))).toEqual(expect.any(Number))
		expect(policy(streamError({}, child('xml-not-well-formed')))).toEqual(expect.any(Number))
	})

	it('stops after device_removed, 516 and replaced', () => {
		expect(policy(streamError({}, child('conflict', { type: 'device_removed' })))).toBe(false)
		expect(policy(streamError({ code: '516' }))).toBe(false)
		expect(policy(streamError({}, child('conflict', { type: 'replaced' })))).toBe(false)
	})

	it('keeps the loggedOut and connectionLost values', () => {
		expect(DisconnectReason.loggedOut).toBe(401)
		expect(DisconnectReason.connectionLost).toBe(408)
	})
})
