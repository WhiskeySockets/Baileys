import { afterEach, describe, expect, it, jest } from '@jest/globals'
import P from 'pino'
import makeWASocket, {
	DEFAULT_CONNECTION_CONFIG,
	makeCacheableSignalKeyStore,
	type SocketConfig,
	type WASocket
} from '../../index'
import { makeBusinessSocket } from '../../Socket/business'
import { makeChatsSocket } from '../../Socket/chats'
import { makeCommunitiesSocket } from '../../Socket/communities'
import { makeGroupsSocket } from '../../Socket/groups'
import { makeMessagesRecvSocket } from '../../Socket/messages-recv'
import { makeMessagesSocket } from '../../Socket/messages-send'
import { makeNewsletterSocket } from '../../Socket/newsletter'
import { makeSocket } from '../../Socket/socket'
import { initAuthCreds } from '../../Utils'

/** A few members of every layer, the live getters and the caches */
const SOME_MEMBERS = [
	'ev',
	'ws',
	'authState',
	'user',
	'status',
	'end',
	'query',
	'profilePictureUrl',
	'groupMetadata',
	'newsletterMetadata',
	'sendMessage',
	'relayMessage',
	'waUploadToServer',
	'rejectCall',
	'getCatalog',
	'communityMetadata',
	'userDevicesCache',
	'placeholderResendCache',
	'scheduledMessageCache'
]

type Members = Record<string, unknown>

const sockets: { end(error: Error | undefined): Promise<void> }[] = []

const makeConfig = (options: Partial<SocketConfig> = {}): SocketConfig => {
	const logger = P({ level: 'silent' })
	const creds = initAuthCreds()
	creds.me = { id: '15550000001:1@s.whatsapp.net', name: 'Test User' }
	const keys = makeCacheableSignalKeyStore({ get: async () => ({}), set: async () => {} }, logger)
	return { ...DEFAULT_CONNECTION_CONFIG, auth: { creds, keys }, logger, autoConnect: false, ...options }
}

const open = (options?: Partial<SocketConfig>): WASocket => {
	const sock = makeWASocket(makeConfig(options))
	sockets.push(sock)
	return sock
}

const membersOf = (value: object) => value as Members

afterEach(async () => {
	for (const sock of sockets.splice(0)) await sock.end(undefined)
})

describe('the socket as a plain object', () => {
	it('has all its members as its own enumerable properties', () => {
		const sock = open()
		expect(Object.getPrototypeOf(sock)).toBe(Object.prototype)
		expect(Object.keys(sock)).toEqual(expect.arrayContaining(SOME_MEMBERS))
		expect(Object.getOwnPropertyNames(sock)).toEqual(Object.keys(sock))
		expect(Object.keys(sock).filter(name => membersOf(sock)[name] === undefined)).toEqual([])
		expect('assertLoggedIn' in sock).toBe(false)
	})

	it.each<[string, (sock: WASocket) => object]>([
		['a spread', sock => ({ ...sock })],
		['Object.assign', sock => Object.assign({}, sock)],
		['Object.entries', sock => Object.fromEntries(Object.entries(sock))],
		['its property descriptors', sock => Object.defineProperties({}, Object.getOwnPropertyDescriptors(sock))],
		[
			'a loop over its own keys',
			sock => {
				const copy: Members = {}
				for (const name in sock) {
					if (Object.prototype.hasOwnProperty.call(sock, name)) copy[name] = membersOf(sock)[name]
				}

				return copy
			}
		]
	])('gives a copy by %s every member', async (_, copyOf) => {
		const sock = open()
		const copy = membersOf(copyOf(sock))
		expect(Object.keys(copy)).toEqual(Object.keys(sock))
		expect(Object.keys(sock).filter(name => copy[name] !== membersOf(sock)[name])).toEqual([])
		await expect((copy as unknown as WASocket).groupMetadata('1@g.us')).rejects.toThrow('Connection Closed')
	})

	it('works with own methods added to a copy, and without the ones left out of it', async () => {
		const { sendPresenceUpdate, ...rest } = open()
		const bot = { ...rest, sendText: (jid: string, text: string) => rest.sendMessage(jid, { text }) }
		expect(typeof sendPresenceUpdate).toBe('function')
		expect('sendPresenceUpdate' in bot).toBe(false)
		expect(bot.user?.id).toBe('15550000001:1@s.whatsapp.net')
		await expect(bot.sendText('15550000002@s.whatsapp.net', 'hi')).rejects.toThrow('Connection Closed')
	})

	it('gives the same function each time, whatever `this` is', async () => {
		const sock = open()
		const { groupMetadata } = sock
		expect(sock.groupMetadata).toBe(groupMetadata)
		await expect(groupMetadata('1@g.us')).rejects.toThrow('Connection Closed')
		await expect(groupMetadata.call(undefined as never, '1@g.us')).rejects.toThrow('Connection Closed')
	})

	it('keeps user and status live', () => {
		const sock = open()
		sock.authState.creds.me = { id: '15550000099:1@s.whatsapp.net' }
		expect(sock.user?.id).toBe('15550000099:1@s.whatsapp.net')
		expect(sock.status).toBe(sock.getStatus())
	})

	it('can be frozen, wrapped and inherited from', async () => {
		const sock = open()
		const { userDevicesCache } = sock
		for (const view of [new Proxy(sock, {}), Object.create(sock) as WASocket, Object.freeze(sock)]) {
			expect(view.user?.id).toBe('15550000001:1@s.whatsapp.net')
			expect(view.userDevicesCache).toBe(userDevicesCache)
			expect(view.waUploadToServer).toBe(sock.waUploadToServer)
			await expect(view.groupMetadata('1@g.us')).rejects.toThrow('Connection Closed')
		}
	})
})

describe('replacing a member of the socket', () => {
	it('replaces it on that socket only', async () => {
		const [a, b] = [open(), open()]
		const own = async () => 'mine'
		a.groupInviteCode = own
		Object.defineProperty(a, 'groupMetadata', { value: own })
		const spy = jest.spyOn(a, 'sendMessage').mockResolvedValue(undefined)
		await a.sendMessage('1@g.us', { text: 'hi' })
		expect(a.groupInviteCode).toBe(own)
		expect(a.groupMetadata).toBe(own)
		expect(spy).toHaveBeenCalledTimes(1)
		expect(b.groupInviteCode).not.toBe(own)
		spy.mockRestore()
		await expect(a.sendMessage('15550000002@s.whatsapp.net', { text: 'hi' })).rejects.toThrow('Connection Closed')
	})

	it("never changes what Baileys' own methods call", async () => {
		const names = Object.keys(open())
		const calls: string[] = []
		for (const name of names) {
			const sock = membersOf(open())
			const method = sock[name]
			if (typeof method !== 'function') continue
			for (const other of names) {
				if (other === name || typeof sock[other] !== 'function') continue
				sock[other] = () => {
					calls.push(`${name} -> ${other}`)
					return Promise.resolve()
				}
			}

			try {
				Promise.resolve(method('1-1@g.us', ['2@s.whatsapp.net'], 'add')).catch(() => {})
			} catch {}
		}

		await new Promise(resolve => setTimeout(resolve, 50))
		expect(calls).toEqual([])
	})
})

describe('the layers of the socket', () => {
	it.each<[string, (config: SocketConfig) => object, string[], string[]]>([
		['makeSocket', makeSocket, ['query', 'onWhatsApp'], ['profilePictureUrl']],
		['makeChatsSocket', makeChatsSocket, ['query', 'profilePictureUrl', 'placeholderResendCache'], ['groupMetadata']],
		['makeGroupsSocket', makeGroupsSocket, ['query', 'groupMetadata'], ['newsletterMetadata']],
		['makeNewsletterSocket', makeNewsletterSocket, ['groupMetadata', 'newsletterMetadata'], ['sendMessage']],
		['makeMessagesSocket', makeMessagesSocket, ['sendMessage', 'assertLoggedIn', 'userDevicesCache'], ['rejectCall']],
		['makeMessagesRecvSocket', makeMessagesRecvSocket, ['sendMessage', 'rejectCall'], ['getCatalog', 'assertLoggedIn']],
		['makeBusinessSocket', makeBusinessSocket, ['rejectCall', 'getCatalog'], ['communityMetadata']],
		['makeCommunitiesSocket', makeCommunitiesSocket, ['getCatalog', 'communityMetadata'], ['assertLoggedIn']]
	])('%s returns its own members and those below it', (_, makeLayer, present, absent) => {
		const layer = makeLayer(makeConfig()) as WASocket
		sockets.push(layer)
		const names = Object.keys({ ...layer })
		expect(names).toEqual(expect.arrayContaining(present))
		expect(names.filter(name => absent.includes(name))).toEqual([])
		expect(names.filter(name => membersOf(layer)[name] === undefined)).toEqual([])
	})

	it.each<[string, (config: SocketConfig) => object]>([
		['makeChatsSocket', makeChatsSocket],
		['makeMessagesSocket', makeMessagesSocket],
		['makeCommunitiesSocket', makeCommunitiesSocket]
	])('%s has a user that can be copied and set', (_, makeLayer) => {
		const layer = makeLayer(makeConfig()) as WASocket
		sockets.push(layer)
		const user = { id: '15550000002:1@s.whatsapp.net' }
		expect({ ...layer }.user?.id).toBe('15550000001:1@s.whatsapp.net')
		expect(Object.getOwnPropertyDescriptor(layer, 'user')).toEqual({
			value: layer.authState.creds.me,
			writable: true,
			enumerable: true,
			configurable: true
		})
		;(layer as { user?: unknown }).user = user
		expect(layer.user).toBe(user)
	})
})
