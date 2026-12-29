import { jest } from '@jest/globals'
import type { CacheStore, WAMessageKey } from '../../Types'
import { claimInboundMessage, makeHandledMessageCache } from '../../Utils/message-claim'
import { TtlCache } from '../../Utils/ttl-cache'

const ME = '15555550100@s.whatsapp.net'
const CHAT = '15555550101@s.whatsapp.net'
const OTHER = '15555550102@s.whatsapp.net'
const GROUP = '120363000000000001@g.us'

describe('claimInboundMessage', () => {
	it('claims each message once, and tells apart the ID, the chat and the sender', async () => {
		const cache = makeHandledMessageCache(600)
		const claim = (key: WAMessageKey) => claimInboundMessage({ key }, cache, ME)
		const keys: WAMessageKey[] = [
			{ id: 'A', remoteJid: CHAT },
			{ id: 'A', remoteJid: CHAT, fromMe: true },
			{ id: 'B', remoteJid: CHAT },
			{ id: 'A', remoteJid: OTHER },
			{ id: 'A', remoteJid: GROUP, participant: CHAT },
			{ id: 'A', remoteJid: GROUP, participant: OTHER },
			// a sender picks the ID, and must not be able to hide another message with it
			{ id: `A:${GROUP}`, remoteJid: CHAT },
			{ id: `A:${CHAT}`, remoteJid: CHAT },
			// the device of a chat isn't part of the ID before it
			{ id: 'A:15555550101', remoteJid: '0@s.whatsapp.net' },
			{ id: 'A', remoteJid: '15555550101:0@s.whatsapp.net' }
		]

		const first = await Promise.all(keys.map(claim))
		expect(first.map(({ duplicate }) => duplicate)).toEqual(keys.map(() => false))
		expect(new Set(first.map(({ key }) => key)).size).toBe(keys.length)

		const again = await Promise.all(keys.map(claim))
		expect(again.map(({ duplicate }) => duplicate)).toEqual(keys.map(() => true))
		await cache.close?.()
	})

	it('retains one copy of the chat in the key of an incoming direct message', async () => {
		const cache = makeHandledMessageCache(600)
		const id = '0123456789ABCDEF0123456789ABCDEF'
		const { key } = await claimInboundMessage({ key: { id, remoteJid: CHAT } }, cache, ME)
		expect(Buffer.byteLength(key ?? '')).toBeLessThan(Buffer.byteLength(`${id}:${CHAT}:${CHAT}`))
		expect(key?.split(CHAT)).toHaveLength(2)
		await cache.close?.()
	})

	it('expires each claim exactly ten minutes after it was made', async () => {
		jest.useFakeTimers()
		const cache = makeHandledMessageCache(600)
		const claim = (id: string) => claimInboundMessage({ key: { id, remoteJid: CHAT } }, cache, ME)
		try {
			await claim('first')
			jest.advanceTimersByTime(1)
			await claim('second')
			jest.advanceTimersByTime(599_998)
			expect((await claim('first')).duplicate).toBe(true)
			jest.advanceTimersByTime(1)
			expect((await claim('first')).duplicate).toBe(false)
			expect((await claim('second')).duplicate).toBe(true)
			jest.advanceTimersByTime(1)
			expect((await claim('second')).duplicate).toBe(false)
		} finally {
			await cache.close?.()
			jest.useRealTimers()
		}
	})

	it('releases one message without the others claimed in the same moment', async () => {
		const cache = makeHandledMessageCache(600)
		const claim = (id: string) => claimInboundMessage({ key: { id, remoteJid: CHAT } }, cache, ME)
		const [failed] = await Promise.all([claim('failed'), claim('handled')])
		await cache.del(failed.key!)
		expect((await claim('failed')).duplicate).toBe(false)
		expect((await claim('handled')).duplicate).toBe(true)
		await cache.close?.()
	})

	it('keeps the whole key in a cache of the caller', async () => {
		for (const cache of [new TtlCache<boolean>({ stdTTL: 600 }), new Map<string, boolean>()]) {
			const store = cache as unknown as CacheStore
			await store.set(`filled:${CHAT}:${CHAT}`, true)
			const claim = (id: string) => claimInboundMessage({ key: { id, remoteJid: CHAT } }, store, ME)
			expect(await claim('filled')).toEqual({ duplicate: true })
			expect(await claim('new')).toEqual({ duplicate: false, key: `new:${CHAT}:${CHAT}` })
			expect(cache.size).toBe(2)
			if (cache instanceof TtlCache) cache.close()
		}
	})
})
