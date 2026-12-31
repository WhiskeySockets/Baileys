import { jest } from '@jest/globals'
import { EventEmitter } from 'events'
import P from 'pino'
import type { BinaryNode } from '../../WABinary'

class SyntheticSocket extends EventEmitter {
	sent: Buffer[] = []
	isOpen = true
	isClosed = false
	isClosing = false
	isConnecting = false
	connect() {}
	async close() {
		this.isOpen = false
	}
	send(bytes: Uint8Array, done?: (error?: Error) => void) {
		this.sent.push(Buffer.from(bytes))
		done?.()
		return true
	}
}

jest.unstable_mockModule('../../Socket/Client/websocket', () => ({ WebSocketClient: SyntheticSocket }))

const { default: makeWASocket } = await import('../../Socket')
const { DEFAULT_CONNECTION_CONFIG, NOISE_WA_HEADER } = await import('../../Defaults')
const { initAuthCreds } = await import('../../Utils/auth-utils')
const { decodeBinaryNode, S_WHATSAPP_NET } = await import('../../WABinary')

const PN = '100000000002@s.whatsapp.net'
const LID = '200000000002@lid'
const GROUP = '120363000000000001@g.us'

const makeSocket = (mappings: Record<string, string> = {}) => {
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		auth: {
			creds: { ...initAuthCreds(), me: { id: '100000000001:1@s.whatsapp.net', name: 'Synthetic' } },
			keys: {
				get: async type => (type === 'lid-mapping' ? mappings : {}) as never,
				set: async () => {}
			}
		},
		logger: P({ level: 'silent' }),
		fireInitQueries: false,
		markOnlineOnConnect: false
	})
	const ws = sock.ws as unknown as SyntheticSocket
	ws.sent = []
	return { sock, ws }
}

// no noise transport is negotiated here, so frames are [intro header?][3-byte length][plain node]
const decodeFrame = async (frame: Buffer) => {
	const intro = Buffer.from(NOISE_WA_HEADER)
	const body = frame.subarray(0, intro.length).equals(intro) ? frame.subarray(intro.length) : frame
	return decodeBinaryNode(body.subarray(3))
}

describe('presenceSubscribe', () => {
	const known = { '100000000002': '200000000002', '200000000002_reverse': '100000000002' }

	it.each([
		['a phone number to its LID', PN, known, LID],
		['a device of a phone number to its LID', '100000000002:5@s.whatsapp.net', known, LID],
		['a LID with a device to the LID', '200000000002:5@lid', {}, LID],
		['a phone number that has no LID to the number', PN, {}, PN],
		['a group to the group', GROUP, {}, GROUP]
	])('subscribes %s', async (_, jid, mappings, to) => {
		const { sock, ws } = makeSocket(mappings)
		const subscriptions: BinaryNode[] = []
		const send = ws.send.bind(ws)
		ws.send = (bytes, done) => {
			void decodeFrame(Buffer.from(bytes)).then(node => {
				if (node.tag === 'presence') {
					subscriptions.push(node)
				} else if (node.attrs.xmlns === 'usync') {
					// WhatsApp knows no LID either
					const { id } = node.attrs
					ws.emit(`TAG:${id}`, { tag: 'iq', attrs: { from: S_WHATSAPP_NET, type: 'result', id }, content: [] })
				}
			})
			return send(bytes, done)
		}

		await sock.presenceSubscribe(jid)
		await new Promise(resolve => setTimeout(resolve, 20))

		expect(subscriptions).toHaveLength(1)
		expect(subscriptions[0]!.attrs).toMatchObject({ to, type: 'subscribe' })
		await sock.end(undefined)
	})
})

describe('presenceSubscribe when the LID lookup fails', () => {
	it('subscribes to the number', async () => {
		const { sock, ws } = makeSocket()
		const subscriptions: BinaryNode[] = []
		const send = ws.send.bind(ws)
		ws.send = (bytes, done) => {
			void decodeFrame(Buffer.from(bytes)).then(node => {
				if (node.tag === 'presence') {
					subscriptions.push(node)
				} else if (node.attrs.xmlns === 'usync') {
					const { id } = node.attrs
					ws.emit(`TAG:${id}`, {
						tag: 'iq',
						attrs: { from: S_WHATSAPP_NET, type: 'error', id },
						content: [{ tag: 'error', attrs: { code: '500', text: 'internal-server-error' } }]
					})
				}
			})
			return send(bytes, done)
		}

		await sock.presenceSubscribe(PN)
		await new Promise(resolve => setTimeout(resolve, 20))

		expect(subscriptions.map(node => node.attrs.to)).toEqual([PN])
		await sock.end(undefined)
	})
})

describe('presence.update', () => {
	const receive = async (node: BinaryNode) => {
		const { sock, ws } = makeSocket()
		const updates: unknown[] = []
		sock.ev.on('presence.update', update => updates.push(update))
		ws.emit('CB:presence', node)
		await new Promise(resolve => setTimeout(resolve, 20))
		await sock.end(undefined)
		return updates
	}

	it.each([
		['1767139200', 1767139200],
		['deny', undefined],
		['none', undefined],
		['error', undefined]
	])('reads last="%s" as %s', async (last, lastSeen) => {
		const updates = await receive({ tag: 'presence', attrs: { from: LID, type: 'unavailable', last } })
		expect(updates).toEqual([
			{ id: LID, presences: { [LID]: { lastKnownPresence: 'unavailable', lastSeen, groupOnlineCount: undefined } } }
		])
	})

	it.each([
		['the count of a group', { from: GROUP, count: '3' }, 3],
		['a group with nobody online as 0', { from: GROUP, type: 'unavailable' }, 0],
		['no count for a person', { from: LID, type: 'unavailable' }, undefined]
	])('has %s', async (_, attrs, groupOnlineCount) => {
		const [update] = (await receive({ tag: 'presence', attrs: attrs })) as [
			{ presences: Record<string, { groupOnlineCount?: number }> }
		]
		expect(update.presences[attrs.from]!.groupOnlineCount).toBe(groupOnlineCount)
	})
})
