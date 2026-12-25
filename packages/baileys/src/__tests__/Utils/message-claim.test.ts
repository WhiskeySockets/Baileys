import type { WAMessage, WAMessageKey } from '../../Types'
import { claimInboundMessage } from '../../Utils/message-claim'
import { TtlCache } from '../../Utils/ttl-cache'

const ME = '15555550100@s.whatsapp.net'
const CHAT = '15555550101@s.whatsapp.net'
const OTHER = '15555550102@s.whatsapp.net'
const GROUP = '120363000000000001@g.us'

describe('claimInboundMessage', () => {
	it('claims each message once, and tells apart the ID, the chat and the sender', async () => {
		const cache = new TtlCache<boolean>({ stdTTL: 600 })
		const claim = (key: WAMessageKey) => claimInboundMessage({ key } as WAMessage, cache, ME)
		const keys: WAMessageKey[] = [
			{ id: 'A', remoteJid: CHAT },
			{ id: 'A', remoteJid: CHAT, fromMe: true },
			{ id: 'B', remoteJid: CHAT },
			{ id: 'A', remoteJid: OTHER },
			{ id: 'A', remoteJid: GROUP, participant: CHAT },
			{ id: 'A', remoteJid: GROUP, participant: OTHER },
			// a sender picks the ID, and must not be able to hide another message with it
			{ id: `A:${GROUP}`, remoteJid: CHAT },
			{ id: `A:${CHAT}`, remoteJid: CHAT }
		]

		const first = await Promise.all(keys.map(claim))
		expect(first.map(({ duplicate }) => duplicate)).toEqual(keys.map(() => false))
		expect(new Set(first.map(({ key }) => key)).size).toBe(keys.length)

		const again = await Promise.all(keys.map(claim))
		expect(again.map(({ duplicate }) => duplicate)).toEqual(keys.map(() => true))
		cache.close()
	})

	it('releases one message without the others claimed in the same moment', async () => {
		const cache = new TtlCache<boolean>({ stdTTL: 600 })
		const claim = (id: string) => claimInboundMessage({ key: { id, remoteJid: CHAT } } as WAMessage, cache, ME)
		const [failed] = await Promise.all([claim('failed'), claim('handled')])
		cache.del(failed.key!)
		expect((await claim('failed')).duplicate).toBe(false)
		expect((await claim('handled')).duplicate).toBe(true)
		cache.close()
	})
})
