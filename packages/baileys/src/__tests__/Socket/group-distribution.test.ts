import { createHash } from 'crypto'
import { groupDistributionHash } from '../../Socket/group-distribution'

describe('groupDistributionHash', () => {
	it('includes duplicate addresses and the sender without reordering devices', () => {
		const devices = [
			{ jid: '7_129:0@hosted.lid' },
			{ jid: '4_2:003:9@c.us' },
			{ jid: '2@lid' },
			{ jid: '2:0@lid' },
			{ jid: '5:bad@hosted' }
		]
		const full = '2.0:0@lid2.0:0@lid4.0:3@s.whatsapp.net5.0:NaN@hosted7.0:0@hosted.lid8.0:0@lid'
		const expected = '2:' + createHash('sha256').update(full).digest().subarray(0, 6).toString('base64')
		const reversed = [...devices].reverse()
		expect(groupDistributionHash(devices, '8@lid')).toBe(expected)
		expect(groupDistributionHash(reversed, '8@lid')).toBe(expected)
		expect(reversed).toEqual([...devices].reverse())
	})

	it('rejects an address without a server separator, including our own', () => {
		expect(() => groupDistributionHash([{ jid: '123' }], '8@lid')).toThrow(TypeError)
		expect(() => groupDistributionHash([], '')).toThrow(TypeError)
	})
})
