import type NodeCache from '@cacheable/node-cache'
import { jest } from '@jest/globals'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { UserFacingSocketConfig } from '../../Types'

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
	send(_data: Uint8Array | string, cb?: (err?: Error) => void) {
		cb?.()
		return true
	}
}

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { makeSession } = await import('../TestUtils/session')

const withSocket = async (
	config: Partial<UserFacingSocketConfig>,
	run: (sock: ReturnType<typeof makeWASocket>) => Promise<void> | void
) => {
	const { state, clear } = await makeSession()
	state.creds.me = { id: '15550000001:1@s.whatsapp.net', name: 'Me' }
	const sock = makeWASocket({ ...DEFAULT_CONNECTION_CONFIG, auth: state, markOnlineOnConnect: false, ...config })
	try {
		await run(sock)
	} finally {
		await sock.end(undefined)
		await clear()
	}
}

const JID = '15550000002@s.whatsapp.net'

describe('recentMessageCache socket config', () => {
	it('sizes the retry cache from recentMessageCache.maxMessages', async () => {
		await withSocket({ recentMessageCache: { maxMessages: 2 } }, sock => {
			const cache = sock.messageRetryManager!
			cache.addRecentMessage(JID, 'A', { conversation: 'a' })
			cache.addRecentMessage(JID, 'B', { conversation: 'b' })
			cache.addRecentMessage(JID, 'C', { conversation: 'c' })
			expect(cache.getRecentMessage(JID, 'A')).toBeUndefined()
			expect(cache.getRecentMessage(JID, 'C')).toBeDefined()
		})
	})

	it('applies recentMessageCache.ttlMs', async () => {
		await withSocket({ recentMessageCache: { ttlMs: 10 } }, async sock => {
			const cache = sock.messageRetryManager!
			cache.addRecentMessage(JID, 'A', { conversation: 'a' })
			await new Promise(resolve => setTimeout(resolve, 40))
			expect(cache.getRecentMessage(JID, 'A')).toBeUndefined()
		})
	})

	it('keeps 256 messages with no time limit when unset', async () => {
		await withSocket({}, async sock => {
			const cache = sock.messageRetryManager!
			for (let i = 0; i < 257; i++) cache.addRecentMessage(JID, `M${i}`, { conversation: `${i}` })
			await new Promise(resolve => setTimeout(resolve, 20))
			expect(cache.getRecentMessage(JID, 'M0')).toBeUndefined()
			expect(cache.getRecentMessage(JID, 'M1')).toBeDefined()
		})
	})

	it('does not create the cache when enableRecentMessageCache is false', async () => {
		await withSocket({ enableRecentMessageCache: false, recentMessageCache: { maxMessages: 10 } }, sock => {
			expect(sock.messageRetryManager).toBeNull()
		})
	})
})

describe('sending a revoke', () => {
	const GROUP = '120363000000000001@g.us'
	const target = { remoteJid: GROUP, fromMe: true, id: 'TARGET' }

	it('keeps the secret and the cached message of the target when the revoke fails before sending', async () => {
		await withSocket(
			{
				cachedGroupMetadata: async () => {
					throw new Error('metadata unavailable')
				}
			},
			async sock => {
				sock.messageSecretStore.remember(
					target,
					{ conversation: 'hi', messageContextInfo: { messageSecret: Buffer.alloc(32, 1) } },
					1700000000
				)
				sock.messageRetryManager!.addRecentMessage(GROUP, 'TARGET', { conversation: 'hi' })

				await expect(
					sock.relayMessage(GROUP, { protocolMessage: { type: 0, key: target } }, { messageId: 'REVOKE' })
				).rejects.toThrow('metadata unavailable')
				await sock.messageSecretStore.flush()

				expect(await sock.messageSecretStore.get(target)).toBeDefined()
				expect(sock.messageRetryManager!.getRecentMessage(GROUP, 'TARGET')).toBeDefined()
			}
		)
	})
})

describe('the caches on the socket', () => {
	it.each(['userDevicesCache', 'scheduledMessageCache', 'placeholderResendCache'] as const)(
		'keeps %s a NodeCache, as apps may use its other methods',
		async name => {
			await withSocket({}, sock => {
				const cache = sock[name] as NodeCache<unknown>
				cache.set('a', 1)
				expect(cache.keys()).toEqual(['a'])
				expect(cache.has('a')).toBe(true)
				expect(cache.mget(['a'])).toEqual({ a: 1 })
			})
		}
	)
})
