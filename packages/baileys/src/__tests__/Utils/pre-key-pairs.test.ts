import { calculateAgreement, calculateSignature, verifySignature } from 'baileys-core'
import type { AuthenticationCreds } from '../../Types'
import { Curve, generateSignalPubKey } from '../../Utils/crypto'
import { prepareKeyPairs, takeKeyPair } from '../../Utils/pre-key-pairs'

test('keys of the runtime work like those of the core', async () => {
	const creds = {} as AuthenticationCreds
	let asked = 0
	await prepareKeyPairs(creds, 2000, () => !!++asked)
	// a failure would stop it, and the core would make the rest
	expect(asked).toBe(2000)
	const seen = new Set<string>()
	for (let i = 0; i < 2000; i++) {
		const own = takeKeyPair(creds)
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
