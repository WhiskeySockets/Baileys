import { expect, it, jest } from '@jest/globals'
import { calculateAgreement } from 'baileys-core'
import * as crypto from 'crypto'

const BASEPOINT = Buffer.alloc(32)
BASEPOINT[0] = 9

let behavior: 'throw' | 'short' = 'throw'
const generateKeyPairSync = jest.fn(() => {
	if (behavior === 'throw') {
		throw new Error('x25519 unavailable')
	}

	return { publicKey: Buffer.alloc(43), privateKey: Buffer.alloc(47) }
})

jest.unstable_mockModule('crypto', () => ({
	...crypto,
	generateKeyPairSync
}))

const { Curve } = await import('../../Utils/crypto')

it('falls back to the core when generateKeyPairSync fails on Bun, and never calls it on Node', () => {
	behavior = 'throw'
	const fromThrow = Curve.generateKeyPair()
	expect(Buffer.from(calculateAgreement(BASEPOINT, fromThrow.private))).toEqual(fromThrow.public)

	behavior = 'short'
	const fromShort = Curve.generateKeyPair()
	expect(Buffer.from(calculateAgreement(BASEPOINT, fromShort.private))).toEqual(fromShort.public)

	if (process.versions.bun) {
		expect(generateKeyPairSync).toHaveBeenCalledTimes(2)
	} else {
		expect(generateKeyPairSync).not.toHaveBeenCalled()
	}
})
