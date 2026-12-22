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
const { makeSession } = await import('../TestUtils/session')

const settle = (ms = 200) => new Promise(resolve => setTimeout(resolve, ms))

const setup = async () => {
	const { state, clear } = await makeSession()
	state.creds.me = { id: '15550000001:1@s.whatsapp.net', name: 'Test User' }
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		auth: state,
		markOnlineOnConnect: false,
		fireInitQueries: false,
		defaultQueryTimeoutMs: 60_000
	})
	deliver = frames => {
		nextFrames = frames
		sock.ws.emit('message', Buffer.alloc(0))
	}

	return {
		receive: async (node: BinaryNode) => {
			deliver!([node])
			await settle()
		},
		teardown: async () => {
			reply = undefined
			deliver = undefined
			sent.length = 0
			await sock.end(undefined)
			await clear()
		}
	}
}

const serverSync = (...names: string[]): BinaryNode => ({
	tag: 'notification',
	attrs: { id: 'sync-1', from: 's.whatsapp.net', type: 'server_sync', t: '1700000000' },
	content: names.map(name => ({ tag: 'collection', attrs: { name, version: '5' } }))
})

const syncRequests = () =>
	sent
		.filter(node => node.tag === 'iq' && node.attrs.xmlns === 'w:sync:app:state')
		.flatMap(node => {
			const sync = Array.isArray(node.content) ? node.content[0] : undefined
			return Array.isArray(sync?.content) ? sync.content.map(c => c.attrs.name) : []
		})

const syncRequestName = (node: BinaryNode) => {
	const sync = Array.isArray(node.content) ? node.content[0] : undefined
	return Array.isArray(sync?.content) ? sync.content[0]?.attrs.name : undefined
}

const serverSyncAcks = () =>
	sent.filter(node => node.tag === 'ack' && node.attrs.id === 'sync-1' && node.attrs.class === 'notification')

/** a reply that ends the sync of the requested collection: no patches, nothing more to fetch */
const emptyCollectionReply = (request: BinaryNode): BinaryNode | undefined => {
	if (request.tag !== 'iq' || request.attrs.xmlns !== 'w:sync:app:state') return undefined
	const sync = Array.isArray(request.content) ? request.content[0] : undefined
	const collection = Array.isArray(sync?.content) ? sync.content[0] : undefined
	return {
		tag: 'iq',
		attrs: { id: request.attrs.id!, type: 'result', from: 's.whatsapp.net' },
		content: [
			{
				tag: 'sync',
				attrs: {},
				content: [{ tag: 'collection', attrs: { name: collection!.attrs.name!, version: '0' } }]
			}
		]
	}
}

describe('server_sync notification', () => {
	it('acks the notification without waiting for the resync', async () => {
		// the sync IQ stays unanswered until the ack has been checked
		const { receive, teardown } = await setup()
		try {
			await receive(serverSync('regular'))
			expect(syncRequests()).toEqual(['regular'])
			expect(serverSyncAcks()).toHaveLength(1)
		} finally {
			// answer it before the socket ends, so its query timer does not outlive the test
			const pending = sent.find(node => node.tag === 'iq' && node.attrs.xmlns === 'w:sync:app:state')
			if (pending) {
				await receive(emptyCollectionReply(pending)!)
			}

			await teardown()
		}
	})

	it('does not let one stalled collection hold up the others', async () => {
		// only critical_block is answered; regular stays pending until the end
		reply = request => {
			const response = emptyCollectionReply(request)
			const sync = response && Array.isArray(response.content) ? response.content[0] : undefined
			const name = Array.isArray(sync?.content) ? sync.content[0]?.attrs.name : undefined
			return name === 'critical_block' ? response : undefined
		}

		const { receive, teardown } = await setup()
		try {
			await receive(serverSync('regular', 'critical_block'))
			expect(syncRequests().sort()).toEqual(['critical_block', 'regular'])
		} finally {
			reply = undefined
			const pending = sent.filter(
				node => node.tag === 'iq' && node.attrs.xmlns === 'w:sync:app:state' && syncRequestName(node) === 'regular'
			)
			for (const node of pending) {
				await receive(emptyCollectionReply(node)!)
			}

			await teardown()
		}
	})

	it('resyncs every collection named in the notification', async () => {
		reply = emptyCollectionReply
		const { receive, teardown } = await setup()
		try {
			await receive(serverSync('regular', 'critical_block'))
			expect(syncRequests().sort()).toEqual(['critical_block', 'regular'])
			expect(serverSyncAcks()).toHaveLength(1)
		} finally {
			await teardown()
		}
	})
})
