import { jest } from '@jest/globals'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { SignalDataTypeMap, SignalKeyStore } from '../../Types'
import type { MultiKeyMutex } from '../../Utils/make-mutex'
import type { BinaryNode } from '../../WABinary'

/** fake socket client that never connects and records each frame the socket sends */
class FakeSocketClient extends AbstractSocketClient {
	sent: Uint8Array[] = []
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
		this.sent.push(typeof data === 'string' ? Buffer.from(data) : data)
		cb?.()
		return true
	}
}

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { proto } = await import('protococktail')
const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { initAuthCreds } = await import('../../Utils')
const { decodeBinaryNode } = await import('../../WABinary')

const lidOf = (sender: number) => `${100_000_000_000 + sender}@lid`
const pnOf = (sender: number) => `${15_550_000_000 + sender}@s.whatsapp.net`
const groupOf = (index: number) => `12036300000000${1000 + index}@g.us`

/** has a mapping before the test starts, the other senders are new */
const KNOWN = 9_000_000

const makeText = (id: string, attrs: BinaryNode['attrs']): BinaryNode => ({
	tag: 'message',
	attrs: { id, addressing_mode: 'lid', type: 'text', t: Math.floor(Date.now() / 1000).toString(), ...attrs },
	content: [{ tag: 'plaintext', attrs: {}, content: proto.Message.encode({ conversation: id }).finish() }]
})

const inGroup = (id: string, sender: number, group = 0) =>
	makeText(id, { from: groupOf(group), participant: lidOf(sender), participant_pn: pnOf(sender) })

const offline = (node: BinaryNode): BinaryNode => ({ ...node, attrs: { ...node.attrs, offline: '0' } })

/** a store that answers without leaving the current turn of the event loop */
const makeKeys = (): SignalKeyStore => {
	const rows: Record<string, Record<string, unknown>> = {}
	return {
		get: async (type, ids) => {
			const result: Record<string, SignalDataTypeMap[typeof type]> = {}
			for (const id of ids) {
				const value = rows[type]?.[id]
				if (value !== undefined && value !== null) result[id] = value as SignalDataTypeMap[typeof type]
			}

			return result
		},
		set: async data => {
			for (const [type, values] of Object.entries(data)) Object.assign((rows[type] ??= {}), values)
		}
	}
}

/** the Noise handshake never runs, so a sent frame is plain: the intro, a length of 3 bytes, then the node */
const decodeSentFrame = async (frame: Uint8Array) => {
	for (const introSize of [0, 4]) {
		const length = (frame[introSize]! << 16) | (frame[introSize + 1]! << 8) | frame[introSize + 2]!
		if (length === frame.length - introSize - 3) {
			return decodeBinaryNode(Buffer.from(frame.subarray(introSize + 3)))
		}
	}

	throw new Error('unrecognised frame')
}

const turns = async (count = 20) => {
	for (let i = 0; i < count; i++) await new Promise(resolve => setImmediate(resolve))
}

describe('messages of one chat', () => {
	let sock: ReturnType<typeof makeWASocket>
	let received: string[]
	let moves: string[]
	/** makes the move of a sender's session wait, or fail */
	let holdMove: ((pn: string) => Promise<void> | undefined) | undefined

	beforeEach(async () => {
		const creds = initAuthCreds()
		creds.me = { id: '1234567890:1@s.whatsapp.net', lid: '99:1@lid', name: 'Test User' }
		sock = makeWASocket({ ...DEFAULT_CONNECTION_CONFIG, auth: { creds, keys: makeKeys() }, markOnlineOnConnect: false })
		received = []
		moves = []
		holdMove = undefined
		sock.ev.on('messages.upsert', ({ messages }) => received.push(...messages.map(({ key }) => key.id!)))
		await sock.signalRepository.lidMapping.storeLIDPNMappings([{ lid: lidOf(KNOWN), pn: pnOf(KNOWN) }])
		const { migrateSession } = sock.signalRepository
		sock.signalRepository.migrateSession = async (pn, lid) => {
			moves.push(pn)
			await holdMove?.(pn)
			return migrateSession(pn, lid)
		}
	})

	afterEach(() => sock.end(undefined))

	const arrive = (...nodes: BinaryNode[]) => {
		for (const node of nodes) sock.ws.emit('CB:message', node)
	}

	const settle = async () => {
		await turns()
		sock.ev.flush()
	}

	const isFree = (jid: string) => (sock.messageMutex as MultiKeyMutex).isFree(jid)

	/** holds the session move of a new sender until the returned function is called */
	const hold = (sender: number) => {
		let release!: () => void
		const held = new Promise<void>(resolve => (release = resolve))
		holdMove = pn => (pn === pnOf(sender) ? held : undefined)
		return release
	}

	const answers = async () => {
		const nodes = await Promise.all((sock.ws as unknown as FakeSocketClient).sent.map(decodeSentFrame))
		return nodes.filter(({ tag }) => tag === 'receipt' || tag === 'ack').map(({ tag, attrs }) => `${tag} ${attrs.id}`)
	}

	// The frames of one chunk are only a few microtasks apart, so a message can arrive at any point of the lookup
	// for the one before it.
	it.each([
		['the same new sender', false],
		['a known sender', true]
	])('keep their order when a new sender is followed by %s', async (_, isKnown) => {
		const expected: string[] = []
		for (let gap = 0; gap < 120; gap++) {
			expected.push(`${gap}-first`, `${gap}-second`)
			arrive(inGroup(`${gap}-first`, gap, gap))
			for (let i = 0; i < gap; i++) await undefined
			arrive(inGroup(`${gap}-second`, isKnown ? KNOWN : gap, gap))
			await turns(4)
		}

		await settle()
		expect(received).toEqual(expected)
	})

	it('are answered and delivered in order when the first lookup is slow', async () => {
		const release = hold(1)
		arrive(inGroup('A', 1), inGroup('B', KNOWN), inGroup('C', 2), inGroup('D', 1))
		await settle()
		expect(received).toEqual([])
		expect(isFree(groupOf(0))).toBe(true)

		release()
		await settle()
		expect(received).toEqual(['A', 'B', 'C', 'D'])
		expect(await answers()).toEqual(['receipt A', 'receipt B', 'receipt C', 'receipt D'])
	})

	it.each([
		['a linked device', ':3@lid', ':3@s.whatsapp.net'],
		['a hosted device', ':99@hosted.lid', ':99@hosted']
	])('keep their order when %s and the phone write', async (_, lidSuffix, pnSuffix) => {
		const release = hold(1)
		holdMove = (
			hold => pn =>
				hold!(pn.replace(/:.*/, '@s.whatsapp.net'))
		)(holdMove)
		const [lid, pn] = [lidOf(1), pnOf(1)]
		arrive(
			makeText('device', { from: lid.replace('@lid', lidSuffix), sender_pn: pn.replace('@s.whatsapp.net', pnSuffix) }),
			// without a phone number there is nothing to look up
			makeText('phone', { from: lid })
		)
		await settle()
		release()
		await settle()
		expect(received).toEqual(['device', 'phone'])
	})

	it('do not hold up other chats', async () => {
		const release = hold(1)
		arrive(inGroup('slow', 1), inGroup('waits', KNOWN), inGroup('other chat', KNOWN, 1), inGroup('new sender', 2, 2))
		await settle()
		expect(received).toEqual(['other chat', 'new sender'])

		release()
		await settle()
		expect(received).toEqual(['other chat', 'new sender', 'slow', 'waits'])
	})

	it('move the session of a new sender once, also from two chats and in both directions', async () => {
		arrive(inGroup('1', 1, 0), inGroup('2', 2, 1), inGroup('3', 2, 0), inGroup('4', 1, 1), inGroup('5', 1, 0))
		await settle()
		expect(received.filter(id => '135'.includes(id))).toEqual(['1', '3', '5'])
		expect(received.filter(id => '24'.includes(id))).toEqual(['2', '4'])
		expect(moves.sort()).toEqual([pnOf(1), pnOf(2)])
	})

	it('go on after a lookup that failed', async () => {
		const release = hold(1)
		const held = holdMove!
		holdMove = pn => (pn === pnOf(2) ? Promise.reject(new Error('store busy')) : held(pn))
		// B fails while A still has its turn
		arrive(inGroup('A', 1), inGroup('B', 2), inGroup('C', KNOWN))
		await settle()
		release()
		await settle()
		expect(received).toEqual(['A', 'C'])
		expect(await answers()).toEqual(['ack B', 'receipt A', 'receipt C'])
	})

	it('are left to the server when the socket ends during a lookup', async () => {
		const release = hold(1)
		arrive(inGroup('A', 1), inGroup('B', KNOWN))
		await turns()
		await sock.end(undefined)
		release()
		await settle()
		expect(received).toEqual([])
		expect(await answers()).toEqual([])
	})

	it('keep status messages in arrival order when the first sender is new', async () => {
		const release = hold(1)
		for (const [id, participant] of [
			['status1', 1],
			['status2', KNOWN]
		] as const) {
			const node = inGroup(id, participant)
			node.tag = 'status'
			node.attrs.from = 'status@broadcast'
			sock.ws.emit('CB:status', node)
		}

		await settle()
		release()
		await settle()
		expect(received).toEqual(['status1', 'status2'])
		expect(await answers()).toEqual(['receipt status1', 'receipt status2'])
	})

	it('keep order across the offline and live boundary', async () => {
		const release = hold(1)
		arrive(offline(inGroup('first', 1)), offline(inGroup('second', KNOWN)), inGroup('third', KNOWN))
		await settle()
		expect(received).toEqual([])

		release()
		await settle()
		expect(received).toEqual(['first', 'second', 'third'])
		expect(await answers()).toEqual(['receipt first', 'receipt second', 'receipt third'])
	})

	it('do not deadlock when a store lookup acquires the public chat mutex', async () => {
		let entered = false
		const { lidMapping } = sock.signalRepository
		lidMapping.getLIDForPN = async () =>
			sock.messageMutex.mutex(groupOf(0), () => {
				entered = true
				return lidOf(1)
			})
		arrive(inGroup('lookup', 1))
		await settle()
		expect(entered).toBe(true)
		expect(received).toEqual(['lookup'])
		expect(isFree(groupOf(0))).toBe(true)
	})

	it('do not deadlock when a mapping migration drains the public message mutex', async () => {
		let drained = false
		holdMove = async () => {
			await sock.messageMutex.exclusive(() => {
				drained = true
			})
		}

		arrive(inGroup('need-mapping', 1))
		await settle()
		expect(drained).toBe(true)
		expect(received).toEqual(['need-mapping'])
		expect(moves).toEqual([pnOf(1)])
		expect(isFree(groupOf(0))).toBe(true)
	})

	it('do not block an exclusive drain or unrelated chats while a lookup is held', async () => {
		const release = hold(1)
		arrive(inGroup('first', 1))
		await settle()

		let drained = false
		void sock.messageMutex.exclusive(() => {
			drained = true
		})
		arrive(inGroup('unrelated', KNOWN, 1))
		await settle()
		expect(drained).toBe(true)
		expect(received).toEqual(['unrelated'])

		release()
		await settle()
		expect(received).toEqual(['unrelated', 'first'])
	})

	it('do not block a burst of 128 messages behind a held sender lookup', async () => {
		const release = hold(1)
		arrive(inGroup('first', 1))
		for (let i = 0; i < 128; i++) arrive(inGroup(`tail-${i}`, KNOWN))
		await settle()
		expect(received).toHaveLength(128)
		expect(isFree(groupOf(0))).toBe(true)

		release()
		await settle()
		expect(received).toHaveLength(129)
		expect(received).toContain('first')
		expect(isFree(groupOf(0))).toBe(true)
	})

	// a message that is let go needs a few microtasks to go on, in which a later one can finish its lookup
	it('keep the order of messages that are ready when too many wait', async () => {
		const wrong: number[] = []
		for (let gap = 0; gap < 80; gap++) {
			received = []
			const release = hold(gap)
			arrive(inGroup('stuck', gap, gap), inGroup('ready', KNOWN, gap))
			await turns(4)
			arrive(inGroup('later', KNOWN, gap))
			for (let i = 0; i < gap; i++) await undefined
			const rest = Array.from({ length: 40 }, (_, i) => `rest-${i}`)
			arrive(...rest.map(id => inGroup(id, KNOWN, gap)))
			await settle()
			if (received.join() !== ['ready', 'later', ...rest].join()) wrong.push(gap)
			release()
			await settle()
			expect(received).toHaveLength(43)
		}

		expect(wrong).toEqual([])
	})

	it('let everything go on when many lookups are stuck behind messages that are ready', async () => {
		const stuck = new Promise<void>(() => {})
		holdMove = pn => (pn === pnOf(KNOWN) ? undefined : stuck)
		arrive(inGroup('stuck', 1), inGroup('ready', KNOWN))
		await turns(4)
		for (let i = 0; i < 40; i++) arrive(inGroup(`stuck-${i}`, 100 + i))
		arrive(inGroup('last', KNOWN))
		await settle()
		expect(received).toEqual(['ready'])
		// 32 may wait behind the first lookup that is stuck
		for (let i = 0; i < 32; i++) arrive(inGroup(`tail-${i}`, KNOWN))
		await settle()
		expect(received).toEqual(['ready', 'last', ...Array.from({ length: 32 }, (_, i) => `tail-${i}`)])
	})

	it('are answered normally when a ready message lets go of very many others', async () => {
		const stuck = new Promise<void>(() => {})
		holdMove = pn => (pn === pnOf(KNOWN) ? undefined : stuck)
		arrive(inGroup('stuck', 1), inGroup('ready', KNOWN))
		await turns(4)
		for (let i = 0; i < 16_384; i++) arrive(inGroup(`stuck-${i}`, 100 + i))
		await settle()
		expect(received).toEqual(['ready'])
		expect(await answers()).toEqual(['receipt ready'])
	}, 20_000)

	it('release a later message after the bounded wait if a sender lookup stays stuck', async () => {
		const release = hold(1)
		arrive(inGroup('stuck', 1), inGroup('after', KNOWN))
		await settle()
		expect(received).toEqual([])
		expect(isFree(groupOf(0))).toBe(true)

		await new Promise(resolve => setTimeout(resolve, 1_150))
		await settle()
		expect(received).toEqual(['after'])
		expect(isFree(groupOf(0))).toBe(true)

		release()
		await settle()
		expect(received).toEqual(['after', 'stuck'])
	})

	it.each([
		['six stuck lookups', 6, false],
		['five waiting offline messages', 5, true]
	])('wait about a second in total behind %s', async (_, count, isOffline) => {
		const stuck = new Promise<void>(() => {})
		holdMove = pn => (pn === pnOf(KNOWN) ? undefined : stuck)
		const earlier = Array.from({ length: count }, (_, i) => inGroup(`earlier-${i}`, isOffline ? KNOWN : i + 1))
		// the queue of offline messages stands still behind another chat
		if (isOffline) arrive(offline(inGroup('stuck', 1, 1)), ...earlier.map(offline))
		else arrive(...earlier)
		const later = [inGroup('later-1', KNOWN), inGroup('later-2', KNOWN), inGroup('later-3', KNOWN)]
		arrive(...later)
		await new Promise(resolve => setTimeout(resolve, 800))
		sock.ev.flush()
		expect(received).toEqual([])

		await new Promise(resolve => setTimeout(resolve, 400))
		await settle()
		expect(received).toEqual(['later-1', 'later-2', 'later-3'])

		// what is still stuck no longer holds up anything
		arrive(inGroup('next', KNOWN))
		await settle()
		expect(received).toEqual(['later-1', 'later-2', 'later-3', 'next'])
	})

	it('respect a lookup supplied by the application for a cached sender', async () => {
		const lookup = jest.spyOn(sock.signalRepository.lidMapping, 'getLIDForPN').mockResolvedValueOnce(lidOf(2))
		arrive(inGroup('cached', KNOWN))
		await settle()
		expect(lookup).toHaveBeenCalledTimes(1)
		expect(moves).toEqual([pnOf(KNOWN)])
		expect(received).toEqual(['cached'])
	})
})
