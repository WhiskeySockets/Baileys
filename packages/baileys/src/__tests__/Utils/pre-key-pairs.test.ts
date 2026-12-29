import { jest } from '@jest/globals'
import { calculateAgreement, calculateSignature, verifySignature } from 'baileys-core'
import type { KeyPair } from '../../Types'
import { Curve, generateSignalPubKey } from '../../Utils/crypto'
import { makeKeyPairs, takeKeyPair, withKeyPairs } from '../../Utils/pre-key-pairs'

test('keys of the runtime work like those of the core', async () => {
	const pairs: KeyPair[] = []
	while (pairs.length < 2000) pairs.push(...(await makeKeyPairs(100, new AbortController().signal)))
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

test('prepared keys are only for the work they were made for, until it first waits', async () => {
	const { signal } = new AbortController()
	const [first, second] = [await makeKeyPairs(3, signal), await makeKeyPairs(2, signal)]
	const made = [...first, ...second]
	const core = jest.spyOn(Curve, 'generateKeyPair')
	const work = async () => {
		const before = takeKeyPair()
		await Promise.resolve()
		return [before, takeKeyPair()]
	}

	const [ofFirst, ofSecond] = await Promise.all([withKeyPairs(first, work), withKeyPairs(second, work)])
	expect(ofFirst[0]).toBe(made[2])
	expect(ofSecond[0]).toBe(made[4])
	expect(core).toHaveBeenCalledTimes(2)
	core.mockRestore()
})

test('makes none when it is stopped before it starts', async () => {
	const stopped = new AbortController()
	stopped.abort('ended')
	expect(await makeKeyPairs(5, stopped.signal)).toEqual([])
})
