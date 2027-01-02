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
const { SERVER_PROP_CODES } = await import('../../Utils/server-props')
const { decodeBinaryNode } = await import('../../WABinary')

const PN = '100000000002@s.whatsapp.net'
const LID = '200000000002@lid'
const EXPIRED = '200000000003@lid'
const STRANGER = '100000000004@s.whatsapp.net'
const GROUP = '120363000000000001@g.us'
const TOKEN = Buffer.from([1, 2, 3])
const now = Math.floor(Date.now() / 1000)
const stored: Record<string, Record<string, unknown>> = {
	'lid-mapping': { '100000000002': '200000000002', '200000000002_reverse': '100000000002' },
	tctoken: {
		[LID]: { token: TOKEN, timestamp: String(now) },
		[EXPIRED]: { token: TOKEN, timestamp: String(now - 60 * 86400) }
	}
}

type Socket = ReturnType<typeof makeWASocket>

/** the nodes `tag` that `action` sends, with the group and lookup settings turned on or off */
const sentBy = async (action: (sock: Socket) => Promise<unknown>, tag: string, enabled = true) => {
	const values = Object.fromEntries([...SERVER_PROP_CODES.values()].map(code => [code, null as string | null]))
	for (const code of ['11261', '11262', '40287']) values[code] = enabled ? '1' : '0'
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		auth: {
			creds: {
				...initAuthCreds(),
				me: { id: '100000000001:1@s.whatsapp.net', name: 'Synthetic' },
				lastPropHash: 'h',
				serverProps: { hash: 'h', values }
			},
			keys: { get: async type => (stored[type] ?? {}) as never, set: async () => {} }
		},
		logger: P({ level: 'silent' }),
		fireInitQueries: false,
		markOnlineOnConnect: false
	})
	const ws = sock.ws as unknown as SyntheticSocket
	ws.sent = []
	// nobody answers, so it ends with the socket
	const done = action(sock).catch(() => {})
	await new Promise(resolve => setTimeout(resolve, 50))
	const found: BinaryNode[] = []
	const visit = (node: BinaryNode) => {
		if (node.tag === tag) found.push(node)
		if (Array.isArray(node.content)) node.content.forEach(visit)
	}

	const intro = Buffer.from(NOISE_WA_HEADER)
	for (const frame of ws.sent) {
		const body = frame.subarray(0, intro.length).equals(intro) ? frame.subarray(intro.length) : frame
		visit(await decodeBinaryNode(body.subarray(3)))
	}

	await sock.end(undefined)
	await done
	return found
}

const people = [PN, LID, EXPIRED, STRANGER]
const tokenOf = (node: BinaryNode, tag: string) => {
	const child = Array.isArray(node.content) ? node.content.find(child => child.tag === tag) : undefined
	return child && Buffer.from(child.content as Uint8Array)
}

describe('privacy tokens', () => {
	it.each<[string, (sock: Socket) => Promise<unknown>]>([
		['groupCreate', sock => sock.groupCreate('Name', people)],
		['adding to a group', sock => sock.groupParticipantsUpdate(GROUP, people, 'add')],
		['communityCreateGroup', sock => sock.communityCreateGroup('Name', people, GROUP)],
		['adding to a community', sock => sock.communityParticipantsUpdate(GROUP, people, 'add')]
	])('go along with %s for the people who gave one', async (_, action) => {
		const participants = await sentBy(action, 'participant')
		expect(participants.map(node => node.attrs.jid)).toEqual(people)
		expect(participants.map(node => tokenOf(node, 'privacy'))).toEqual([TOKEN, TOKEN, undefined, undefined])

		const without = await sentBy(action, 'participant', false)
		expect(without.map(node => tokenOf(node, 'privacy'))).toEqual(people.map(() => undefined))
	})

	it('stay with their people when the app changes its list meanwhile', async () => {
		const list = [LID, STRANGER]
		const participants = await sentBy(sock => {
			const created = sock.groupCreate('Name', list)
			list.reverse()
			return created
		}, 'participant')
		expect(participants.map(node => [node.attrs.jid, tokenOf(node, 'privacy')])).toEqual([
			[LID, TOKEN],
			[STRANGER, undefined]
		])
	})

	it('stay out of removals', async () => {
		const participants = await sentBy(sock => sock.groupParticipantsUpdate(GROUP, people, 'remove'), 'participant')
		expect(participants.map(node => tokenOf(node, 'privacy'))).toEqual(people.map(() => undefined))
	})

	it('go along with onWhatsApp, before what is asked', async () => {
		const lookUp = (sock: Socket) => sock.onWhatsApp('+100000000002', PN, LID, STRANGER)
		const users = await sentBy(lookUp, 'user')
		expect(users.map(node => tokenOf(node, 'tctoken'))).toEqual([TOKEN, TOKEN, undefined, TOKEN])
		expect((users[0]!.content as BinaryNode[])[0]!.tag).toBe('tctoken')

		const without = await sentBy(lookUp, 'user', false)
		expect(without.map(node => tokenOf(node, 'tctoken'))).toEqual(users.map(() => undefined))
	})
})
