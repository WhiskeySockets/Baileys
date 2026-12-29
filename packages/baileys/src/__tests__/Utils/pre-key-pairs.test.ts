import { jest } from '@jest/globals'
import { calculateAgreement, calculateSignature, verifySignature } from 'baileys-core'
import type { AuthenticationCreds } from '../../Types'
import { Curve, generateSignalPubKey } from '../../Utils/crypto'
import { prepareKeyPairs, takeKeyPair } from '../../Utils/pre-key-pairs'

test('keys of the runtime work like those of the core', async () => {
	const creds = {} as AuthenticationCreds
	const { signal } = new AbortController()
	await prepareKeyPairs(creds, 2000, signal)
	const core = jest.spyOn(Curve, 'generateKeyPair')
	const pairs = Array.from({ length: 2000 }, () => takeKeyPair(creds))
	expect(core).not.toHaveBeenCalled()
	core.mockRestore()
	const seen = new Set<string>()
	for (const [i, own] of pairs.entries()) {
		const core = Curve.generateKeyPair()
		seen.add(Buffer.from(own.private).toString('hex'))
		expect([own.private.length, own.public.length, own.private[0]! & 7, own.private[31]! & 192]).toEqual([
			32, 32, 0, 64
		])
		const a = calculateAgreement(generateSignalPubKey(core.public), own.private)
		expect(Buffer.from(a).equals(Buffer.from(calculateAgreement(generateSignalPubKey(own.public), core.private)))).toBe(
			true
		)
		const text = Buffer.from('message ' + i)
		expect(verifySignature(generateSignalPubKey(own.public), text, calculateSignature(own.private, text))).toBe(true)
	}

	expect(seen.size).toBe(2000)
}, 60000)
