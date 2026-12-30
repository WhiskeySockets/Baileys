import { expect, it, jest } from '@jest/globals'
import * as crypto from 'crypto'

jest.unstable_mockModule('crypto', () => ({
	...crypto,
	createPrivateKey: undefined,
	createPublicKey: undefined,
	diffieHellman: undefined
}))

const { toX25519PrivateKey, toX25519PublicKey } = await import('../../Utils/x25519-native')
const { exchangeFramesAfterHandshake } = await import('../fixtures/noise-server')

it('finishes the handshake in a runtime without native X25519', async () => {
	expect(toX25519PrivateKey(crypto.randomBytes(32))).toBeUndefined()
	expect(toX25519PublicKey(crypto.randomBytes(32))).toBeUndefined()
	await exchangeFramesAfterHandshake()
})
