import { areJidsSameUser, isJidBot, jidDecode, jidEncode, jidNormalizedUser } from '../../WABinary/jid-utils'

describe('jidDecode', () => {
	it.each([
		['123@s.whatsapp.net', '123', 's.whatsapp.net', 0, undefined],
		['123:0@lid', '123', 'lid', 1, 0],
		['123_7:04@hosted', '123', 'hosted', 128, 4],
		['123_7:99@hosted.lid', '123', 'hosted.lid', 129, 99],
		['123_1:4@s.whatsapp.net', '123', 's.whatsapp.net', 1, 4],
		['123__7:4:5@s.whatsapp.net', '123', 's.whatsapp.net', 0, 4],
		['123_0x10_7::5@s.whatsapp.net', '123', 's.whatsapp.net', 16, undefined],
		['123_7@c.us', '123', 'c.us', 7, undefined],
		['123_7_8:4:5@c.us', '123', 'c.us', 7, 4],
		['123_:4@c.us', '123', 'c.us', 0, 4],
		['123::4@c.us', '123', 'c.us', 0, undefined],
		['123:4_1@c.us', '123', 'c.us', 0, NaN],
		['123_x@c.us', '123', 'c.us', NaN, undefined],
		['@s.whatsapp.net', '', 's.whatsapp.net', 0, undefined],
		['123@a:b_c@d', '123', 'a:b_c@d', 0, undefined]
	])('reads user, agent and device of %s', (jid, user, server, domainType, device) => {
		expect(jidDecode(jid)).toStrictEqual({ user, server, domainType, device })
	})

	it.each([undefined, '', '123', '123:4'])('refuses %s', jid => {
		expect(jidDecode(jid)).toBeUndefined()
	})
})

describe('jidNormalizedUser', () => {
	it.each([
		[undefined, ''],
		['', ''],
		['not a jid', ''],
		['123@lid', '123@lid'],
		['123:4@lid', '123@lid'],
		['123_2@hosted.lid', '123@hosted.lid'],
		['123_2:4@s.whatsapp.net', '123@s.whatsapp.net'],
		['123@c.us', '123@s.whatsapp.net'],
		['123_7:4@c.us', '123@s.whatsapp.net'],
		['123-456@g.us', '123-456@g.us'],
		['@lid', '@lid'],
		['123@a:b_c@d', '123@a:b_c@d'],
		['123@x@c.us', '123@x@c.us']
	])('normalizes %s to %s', (jid, expected) => {
		expect(jidNormalizedUser(jid)).toBe(expected)
	})
})

describe('isJidBot', () => {
	it.each([
		['13135550002@c.us', true],
		['13165550012@c.us', true],
		['1316555001@c.us', false],
		['13135550002@s.whatsapp.net', false],
		['13135550002@lid', false],
		['13135550002:1@c.us', false],
		['131355500021@c.us', false],
		['13135550002@x@c.us', true],
		['15551234567@c.us', false],
		['', ''],
		[undefined, undefined]
	])('answers for %s', (jid, expected) => {
		expect(isJidBot(jid)).toBe(expected)
	})
})

describe('random addresses', () => {
	/** always splits, and builds the address again from its parts */
	const split = (jid: string) => {
		const at = jid.indexOf('@')
		if (at < 0) return undefined
		const [userAgent, device] = jid.slice(0, at).split(':')
		const [user, agent] = userAgent!.split('_')
		const server = jid.slice(at + 1)
		const domainType = { lid: 1, hosted: 128, 'hosted.lid': 129 }[server] ?? (agent ? parseInt(agent) : 0)
		return { user: user!, device: device ? +device : undefined, server, domainType }
	}

	let seed = 1
	const pick = <T>(from: readonly T[]) => {
		seed = (Math.imul(seed, 48271) >>> 0) % 0x7fffffff
		return from[seed % from.length]!
	}

	const pieces = [
		'123',
		'15551234567',
		'1',
		'0',
		'',
		'@',
		':',
		'_',
		':7',
		'_1',
		'_7a',
		'-',
		'.',
		'@@',
		'é',
		'@lid',
		'@c.us'
	]
	const servers = ['@s.whatsapp.net', '@c.us', '@lid', '@g.us', '@hosted', '@hosted.lid', '@newsletter', '@', '']
	const address = () => pick(pieces) + pick(pieces) + pick(pieces) + pick(servers)

	it('gives the same as splitting every address', () => {
		for (let i = 0; i < 20_000; i++) {
			const jid = address()
			const other = address()
			const parts = split(jid)
			const decoded = jidDecode(jid)
			expect([jid, decoded?.user, decoded?.device, decoded?.server, decoded?.domainType]).toEqual([
				jid,
				parts?.user,
				parts?.device,
				parts?.server,
				parts?.domainType
			])
			const server = parts?.server === 'c.us' ? 's.whatsapp.net' : parts?.server
			const normalized = parts ? jidEncode(parts.user, server as 'lid') : ''
			expect([jid, jidNormalizedUser(jid)]).toEqual([jid, normalized])
			expect([jid, other, areJidsSameUser(jid, other)]).toEqual([jid, other, parts?.user === split(other)?.user])
		}
	})
})
