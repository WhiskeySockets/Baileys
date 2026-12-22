import { jest } from '@jest/globals'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { BinaryNode } from '../../WABinary'
import { decodeBinaryNode } from '../../WABinary'

/** every node the socket sent, decoded */
const sent: BinaryNode[] = []
/** answers an IQ the socket sent; undefined leaves it unanswered */
let reply: ((request: BinaryNode) => BinaryNode | undefined) | undefined
let deliver: ((frames: BinaryNode[]) => void) | undefined

class FakeSocketClient extends AbstractSocketClient {
	get isOpen() {
		return true
	}
	get isClosed() {
		return false
	}
	get isClosing() {
		return false
	}
	get isConnecting() {
		return false
	}
	connect() {}
	close() {}
	send(data: Uint8Array | string, cb?: (err?: Error) => void) {
		cb?.()
		if (typeof data !== 'string') {
			void decodeBinaryNode(Buffer.from(data))
				.then(node => {
					sent.push(node)
					const response = reply?.(node)
					if (response) {
						setImmediate(() => deliver?.([response]))
					}
				})
				.catch(() => {})
		}

		return true
	}
}

let nextFrames: BinaryNode[] = []

jest.unstable_mockModule('../../Utils/noise-handler', () => ({
	verifyNoiseCertificateChain: () => {},
	makeNoiseHandler: () => ({
		encodeFrame: (data: Uint8Array) => data,
		encrypt: (data: Uint8Array) => data,
		processHandshake: async () => new Uint8Array(),
		finishInit: async () => {},
		decodeFrame: async (_data: Uint8Array, onFrame: (frame: BinaryNode) => void) => {
			const frames = nextFrames
			nextFrames = []
			for (const frame of frames) {
				onFrame(frame)
			}
		}
	})
}))

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { extractCommunityMetadata } = await import('../../Socket/communities')
const { makeSession } = await import('../TestUtils/session')

const setup = async () => {
	const { state, clear } = await makeSession()
	state.creds.me = { id: '15550000001:1@s.whatsapp.net', name: 'Test User' }
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		auth: state,
		markOnlineOnConnect: false,
		fireInitQueries: false,
		defaultQueryTimeoutMs: 5_000
	})
	deliver = frames => {
		nextFrames = frames
		sock.ws.emit('message', Buffer.alloc(0))
	}

	return {
		sock,
		teardown: async () => {
			reply = undefined
			deliver = undefined
			sent.length = 0
			await sock.end(undefined)
			await clear()
		}
	}
}

/** what the server sends for a community (parent group): a <group> carrying <parent/>, not a <community> */
const parentGroupNode = (id: string, subject: string): BinaryNode => ({
	tag: 'group',
	attrs: { id, subject, creation: '1700000000', s_t: '1700000000', creator: '15550000002@s.whatsapp.net' },
	content: [
		{ tag: 'parent', attrs: { default_membership_approval_mode: 'request_required' } },
		{ tag: 'participant', attrs: { jid: '15550000001@s.whatsapp.net', type: 'superadmin' } },
		{
			tag: 'description',
			attrs: { id: 'desc-1' },
			content: [{ tag: 'body', attrs: {}, content: Buffer.from('About') }]
		}
	]
})

const plainGroupNode = (id: string, subject: string): BinaryNode => ({
	tag: 'group',
	attrs: { id, subject, creation: '1700000000', s_t: '1700000000' },
	content: [{ tag: 'participant', attrs: { jid: '15550000001@s.whatsapp.net' } }]
})

const iqResult = (request: BinaryNode, content: BinaryNode[]): BinaryNode => ({
	tag: 'iq',
	attrs: { id: request.attrs.id!, type: 'result', from: 'g.us' },
	content
})

describe('extractCommunityMetadata', () => {
	it('parses a community returned as <group> with <parent/>', () => {
		const meta = extractCommunityMetadata({
			tag: 'iq',
			attrs: { type: 'result' },
			content: [parentGroupNode('120363000000000001', 'My Community')]
		})

		expect(meta.id).toBe('120363000000000001@g.us')
		expect(meta.subject).toBe('My Community')
		expect(meta.isCommunity).toBe(true)
		expect(meta.desc).toBe('About')
		expect(meta.participants).toEqual([
			expect.objectContaining({ id: '15550000001@s.whatsapp.net', admin: 'superadmin' })
		])
	})

	it('still parses a <community> node', () => {
		const meta = extractCommunityMetadata({
			tag: 'iq',
			attrs: { type: 'result' },
			content: [{ ...parentGroupNode('120363000000000001', 'My Community'), tag: 'community' }]
		})

		expect(meta.id).toBe('120363000000000001@g.us')
		expect(meta.subject).toBe('My Community')
	})

	it('throws a Boom with the server error when there is no metadata node', () => {
		expect(() =>
			extractCommunityMetadata({
				tag: 'iq',
				attrs: { type: 'error' },
				content: [{ tag: 'error', attrs: { code: '404', text: 'item-not-found' } }]
			})
		).toThrow('item-not-found')
	})
})

describe('community queries', () => {
	it('communityMetadata reads the <group><parent/> response', async () => {
		reply = request =>
			request.tag === 'iq' && request.attrs.xmlns === 'w:g2'
				? iqResult(request, [parentGroupNode('120363000000000001', 'My Community')])
				: undefined
		const { sock, teardown } = await setup()
		try {
			const meta = await sock.communityMetadata('120363000000000001@g.us')
			expect(meta.subject).toBe('My Community')
			expect(meta.isCommunity).toBe(true)
		} finally {
			await teardown()
		}
	})

	it('communityFetchAllParticipating returns the parent groups from <groups>', async () => {
		reply = request =>
			request.tag === 'iq' && request.attrs.xmlns === 'w:g2'
				? iqResult(request, [
						{
							tag: 'groups',
							attrs: {},
							content: [
								parentGroupNode('120363000000000001', 'My Community'),
								plainGroupNode('120363000000000002', 'Plain group')
							]
						}
					])
				: undefined
		const { sock, teardown } = await setup()
		try {
			const all = await sock.communityFetchAllParticipating()
			expect(Object.keys(all)).toEqual(['120363000000000001@g.us'])
			expect(all['120363000000000001@g.us']?.subject).toBe('My Community')
			expect(all['120363000000000001@g.us']?.isCommunity).toBe(true)
		} finally {
			await teardown()
		}
	})
})
