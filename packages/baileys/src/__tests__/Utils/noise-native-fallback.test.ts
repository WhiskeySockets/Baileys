import { describe, expect, it, jest } from '@jest/globals'
import * as crypto from 'crypto'

const privateKey = jest.fn(crypto.createPrivateKey)
const publicKey = jest.fn(crypto.createPublicKey)
const agree = jest.fn(crypto.diffieHellman)

jest.unstable_mockModule('crypto', () => ({
	...crypto,
	createPrivateKey: privateKey,
	createPublicKey: publicKey,
	diffieHellman: agree
}))

const { exchangeFramesAfterHandshake } = await import('../fixtures/noise-server')

describe('Noise X25519 provider', () => {
	it('imports each key once across the three agreements', async () => {
		await exchangeFramesAfterHandshake()
		expect(privateKey).toHaveBeenCalledTimes(2)
		expect(publicKey).toHaveBeenCalledTimes(2)
		expect(agree).toHaveBeenCalledTimes(3)
	})

	it.each([privateKey, publicKey, agree])('falls back when provider operation %# is unsupported', async operation => {
		operation.mockImplementationOnce(() => {
			throw new Error('X25519 unavailable')
		})
		await exchangeFramesAfterHandshake()
	})
})
