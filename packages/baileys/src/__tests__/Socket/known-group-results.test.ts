import { jest } from '@jest/globals'
import { EventEmitter } from 'events'
import P from 'pino'
import { proto } from '../../../WAProto/index.js'
import type { AuthenticationState, GroupMetadata, SignalDataTypeMap, SocketConfig } from '../../Types'
import type { BinaryNode, FullJid } from '../../WABinary'

class SyntheticSocket extends EventEmitter {
	sent: Buffer[] = []
	isOpen = true
	isClosed = false
	isClosing = false
	isConnecting = false
	onSent?: () => void
	connect() {}
	async close() {
		this.isOpen = false
	}
	send(bytes: Uint8Array, done?: (error?: Error) => void) {
		this.sent.push(Buffer.from(bytes))
		done?.()
		this.onSent?.()
		return true
	}
}

jest.unstable_mockModule('../../Socket/Client/websocket', () => ({ WebSocketClient: SyntheticSocket }))
const { makeMessagesSocket } = await import('../../Socket/messages-send')
const { DEFAULT_CONNECTION_CONFIG, NOISE_WA_HEADER } = await import('../../Defaults')
const { initAuthCreds } = await import('../../Utils/auth-utils')
const { makeBoundedLRU } = await import('../../Utils/bounded-lru')
const { makeLibSignalRepository } = await import('../../Signal/libsignal')
const { decodeBinaryNode, getBinaryNodeChild, getBinaryNodeChildren, jidDecode } = await import('../../WABinary')

const GROUP = '120363000000001@g.us'
const ME = { id: '100000000001:1@s.whatsapp.net', lid: '100000000002:1@lid', name: 'Me' }
const TEXT: proto.IMessage = { conversation: 'hello' }
const userOf = (i: number) => `${200000000000 + i}@lid`

/** The members, and the devices WhatsApp knows of each one */
type World = { members: string[]; devices: Map<string, number[]> }

const createAuthState = (): AuthenticationState => {
	const rows = new Map<string, unknown>()
	return {
		creds: { ...initAuthCreds(), me: ME },
		keys: {
			get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) =>
				Object.fromEntries(ids.filter(id => rows.has(`${type}/${id}`)).map(id => [id, rows.get(`${type}/${id}`)])) as {
					[id: string]: SignalDataTypeMap[T]
				},
			set: async data => {
				for (const [type, entries] of Object.entries(data)) {
					for (const [id, value] of Object.entries(entries)) rows.set(`${type}/${id}`, value)
				}
			}
		}
	}
}

/** the app's device cache: hands out its own arrays, or a copy each time */
const makeDeviceCache = (copies: boolean) => {
	const rows = new Map<string, FullJid[]>()
	return {
		rows,
		get: <T>(key: string) => (copies ? structuredClone(rows.get(key)) : rows.get(key)) as T | undefined,
		set: (key: string, value: unknown) => void rows.set(key, value as FullJid[]),
		del: (key: string) => void rows.delete(key),
		flushAll: () => rows.clear()
	}
}

const setup = async (world: World, config: Partial<SocketConfig>) => {
	const recipients = makeBoundedLRU<string, Set<string>>(1024)
	const sock = makeMessagesSocket(
		{
			...DEFAULT_CONNECTION_CONFIG,
			auth: createAuthState(),
			logger: P({ level: 'silent' }),
			transactionOpts: { maxCommitRetries: 1, delayBetweenTriesMs: 0 },
			detectGroupDistributionMismatch: true,
			makeSignalRepository: (auth, logger, lookup) => {
				const repo = makeLibSignalRepository(auth, logger, lookup)
				repo.validateSession = async () => ({ exists: true })
				repo.encryptMessage = async () => ({ type: 'msg', ciphertext: Buffer.from('pairwise') })
				repo.encryptGroupMessage = async () => ({
					ciphertext: Buffer.from('group'),
					senderKeyDistributionMessage: Buffer.from('key')
				})
				return repo
			},
			...config
		},
		undefined,
		undefined,
		recipients
	)
	const transport = sock.ws as unknown as SyntheticSocket
	const seen: BinaryNode[] = []
	let read = 0
	const answer = async () => {
		while (read < transport.sent.length) {
			const frame = transport.sent[read++]!
			const node = await decodeBinaryNode(
				frame.subarray(frame.subarray(0, 4).equals(Buffer.from(NOISE_WA_HEADER)) ? 7 : 3)
			)
			seen.push(node)
			if (node.tag !== 'iq') continue
			let content: BinaryNode[] = []
			if (node.attrs.xmlns === 'w:g2') {
				const members = world.members.map(jid => ({ tag: 'participant', attrs: { jid } }))
				const attrs = { id: GROUP, subject: 'Group', addressing_mode: 'lid', creation: '1', s_t: '1' }
				content = [{ tag: 'group', attrs, content: members }]
			} else if (node.attrs.xmlns === 'usync') {
				const list = getBinaryNodeChild(getBinaryNodeChild(node, 'usync'), 'list')
				const users = getBinaryNodeChildren(list, 'user').map(({ attrs }) => {
					const devices = (world.devices.get(attrs.jid!) ?? [0]).map(id => ({
						tag: 'device',
						attrs: { id: String(id), 'key-index': '1', ...(id === 99 ? { is_hosted: 'true' } : {}) }
					}))
					const deviceList = { tag: 'device-list', attrs: {}, content: devices }
					return {
						tag: 'user',
						attrs: { jid: attrs.jid! },
						content: [{ tag: 'devices', attrs: {}, content: [deviceList] }]
					}
				})
				content = [{ tag: 'usync', attrs: {}, content: [{ tag: 'list', attrs: {}, content: users }] }]
			}

			const result = { tag: 'iq', attrs: { type: 'result', id: node.attrs.id!, from: node.attrs.to! }, content }
			setImmediate(() => {
				transport.emit('CB:iq,type:result', result)
				transport.emit(`TAG:${node.attrs.id}`, result)
			})
		}
	}

	transport.onSent = () => void answer()
	await new Promise<void>(resolve => process.nextTick(resolve))
	return {
		sock,
		queries: () => seen.filter(node => node.attrs.xmlns === 'w:g2').length,
		send: async (messageId: string, options = {}) => {
			await sock.relayMessage(GROUP, TEXT, { messageId, ...options })
			await answer()
			const message = seen.find(node => node.tag === 'message' && node.attrs.id === messageId)!
			const keyed = getBinaryNodeChildren(getBinaryNodeChild(message, 'participants'), 'to')
			return {
				hash: message.attrs.phash,
				keyed: keyed.map(({ attrs }) => attrs.jid),
				mayRetry: [...recipients.get(`${GROUP}\u0000${messageId}`)!].sort()
			}
		}
	}
}

/** changes the array the cache holds, and with `alsoFirst` the first object in it too */
const changeInPlace = (rows: Map<string, FullJid[]>, jid: string, devices: number[], alsoFirst: boolean) => {
	const list = rows.get(jid)
	if (!list) return
	const { user, server } = jidDecode(jid)!
	const updated = devices.map(device => ({ user, server, device }))
	if (alsoFirst) Object.assign(list[0]!, updated[0])
	list.splice(0, list.length, ...updated)
}

const makeRandom = (seed: number) => () => {
	seed = (seed + 0x6d2b79f5) | 0
	let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
	t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
	return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32
}

describe('what a message takes over from the last one', () => {
	const SEEDS = 12
	it.each([
		['the app changes its device lists in place', false],
		['the app returns copies of its device lists', true]
	])('is the same as worked out again, when %s', async (_, copies) => {
		for (let seed = 1; seed <= SEEDS; seed++) {
			const random = makeRandom(seed)
			const pick = <T>(from: T[]) => from[Math.floor(random() * from.length)]!
			const own = '100000000002@lid'
			const world: World = { members: [own, ...[1, 2, 3, 4, 5].map(userOf)], devices: new Map([[own, [0, 1, 4]]]) }
			const caches = [makeDeviceCache(copies), makeDeviceCache(copies)]
			// with a list from the app nothing is taken over
			const cachedGroupMetadata = async () =>
				({
					id: GROUP,
					addressingMode: 'lid',
					participants: world.members.map(id => ({ id }))
				}) as unknown as GroupMetadata
			const kept = await setup(world, { userDevicesCache: caches[0] })
			const plain = await setup(world, { userDevicesCache: caches[1], cachedGroupMetadata })

			for (let step = 0; step < 40; step++) {
				const user = pick(world.members)
				const devices = world.devices.get(user) ?? [0]
				const change = Math.floor(random() * 8)
				let options = {}
				if (change === 0 || (change === 1 && world.members.length > 2 && user !== own)) {
					if (change === 0) world.members.splice(Math.floor(random() * 3), 0, userOf(100 + step))
					else world.members = world.members.filter(member => member !== user)
					kept.sock.ws.emit('CB:notification,type:w:gp2', { tag: 'notification', attrs: { from: GROUP }, content: [] })
				} else if (change === 2 || change === 3 || change === 4) {
					const next = change === 2 || devices.length < 2 ? [...devices, pick([5, 6, 7, 99])] : devices.slice(0, -1)
					if (change === 4) next.reverse()
					world.devices.set(user, [...new Set(next)])
					const alsoFirst = random() < 0.5
					for (const { rows } of caches) changeInPlace(rows, user, world.devices.get(user)!, alsoFirst)
				} else if (change === 5) {
					world.devices.set(user, [0, pick([8, 9])])
					options = { useUserDevicesCache: false }
				}

				const id = `${seed}-${step}`
				const result = await kept.send(id, options)
				expect(result.hash).toMatch(/^2:/)
				expect({ id, ...result }).toEqual({ id, ...(await plain.send(id, options)) })
			}

			expect(plain.queries()).toBe(0)
			expect(kept.queries()).toBeLessThan(25)
			await Promise.all([kept.sock.end(undefined), plain.sock.end(undefined)])
		}
	})

	it('is not used for a list from the app', async () => {
		const world: World = { members: [1, 2].map(userOf), devices: new Map() }
		let fromApp: GroupMetadata | undefined
		const { send, sock } = await setup(world, { cachedGroupMetadata: async () => fromApp })
		await send('asked')
		expect((await send('kept')).mayRetry).toEqual(world.members)
		// the same devices, with the phone number of one member
		const phoneNumber = '300000000001@s.whatsapp.net'
		const participants = world.members.map((id, i) => ({ id, ...(i ? {} : { phoneNumber }) }))
		fromApp = { id: GROUP, addressingMode: 'lid', participants } as unknown as GroupMetadata
		expect((await send('app')).mayRetry).toEqual([...world.members, phoneNumber])
		fromApp = undefined
		expect((await send('kept again')).mayRetry).toEqual(world.members)
		await sock.end(undefined)
	})
})
