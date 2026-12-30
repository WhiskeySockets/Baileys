import { expect, it, jest } from '@jest/globals'
import { calculateAgreement } from 'baileys-core'
import * as crypto from 'crypto'

let behavior: 'throw' | 'zeros' | 'short' = 'throw'
const diffieHellman = jest.fn(() => {
	if (behavior === 'throw') {
		throw new Error('diffieHellman unavailable')
	}

	if (behavior === 'zeros') {
		return Buffer.alloc(32, 0)
	}

	return Buffer.alloc(31, 1)
})

jest.unstable_mockModule('crypto', () => ({
	...crypto,
	diffieHellman
}))

const { Curve, generateSignalPubKey } = await import('../../Utils/crypto')

it('falls back to the core when diffieHellman fails or returns invalid output on Bun, and never calls it on Node', () => {
	const a = Curve.generateKeyPair()
	const b = Curve.generateKeyPair()
	const expected = Buffer.from(calculateAgreement(generateSignalPubKey(b.public), a.private))

	for (const next of ['throw', 'zeros', 'short'] as const) {
		behavior = next
		expect(Curve.sharedKey(a.private, b.public)).toEqual(expected)
	}

	if (process.versions.bun) {
		expect(diffieHellman).toHaveBeenCalledTimes(3)
	} else {
		expect(diffieHellman).not.toHaveBeenCalled()
	}
})
