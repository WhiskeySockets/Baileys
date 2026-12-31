import { Curve, generateOrGetPreKeys, initAuthCreds } from '../../Utils'

describe('one-time key generation', () => {
	it.each([0, 1, 27, 28, 29, 56, 812])('makes only the %i missing keys and preserves the reserved range', count => {
		const creds = { ...initAuthCreds(), firstUnuploadedPreKeyId: 41, nextPreKeyId: 47 }
		const { newPreKeys, lastPreKeyId, preKeysRange } = generateOrGetPreKeys(creds, count + 6)
		expect(preKeysRange).toEqual([41, count + 6])
		expect(lastPreKeyId).toBe(46 + count)
		expect(Object.keys(newPreKeys)).toEqual(Array.from({ length: count }, (_, index) => String(47 + index)))
		expect(creds.nextPreKeyId).toBe(47)

		const base = Buffer.alloc(32)
		base[0] = 9
		const publicKeys = new Set<string>()
		for (const pair of Object.values(newPreKeys)) {
			expect(pair.private).toHaveLength(32)
			expect(pair.public).toHaveLength(32)
			expect(Curve.sharedKey(pair.private, base)).toEqual(pair.public)
			publicKeys.add(Buffer.from(pair.public).toString('hex'))
		}

		expect(publicKeys.size).toBe(count)
	})

	it('never repeats a private or public key across consecutive 812-key batches', () => {
		const creds = initAuthCreds()
		const first = generateOrGetPreKeys(creds, 812)
		const second = generateOrGetPreKeys({ ...creds, firstUnuploadedPreKeyId: 813, nextPreKeyId: 813 }, 812)

		const privs = new Set<string>()
		const pubs = new Set<string>()
		for (const pair of [...Object.values(first.newPreKeys), ...Object.values(second.newPreKeys)]) {
			privs.add(Buffer.from(pair.private).toString('hex'))
			pubs.add(Buffer.from(pair.public).toString('hex'))
		}

		expect(privs.size).toBe(1624)
		expect(pubs.size).toBe(1624)
	})
})
