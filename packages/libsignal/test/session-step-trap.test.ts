import { expect, it, jest } from '@jest/globals'
import * as core from 'baileys-core'

const advanceSession = jest.fn(() => {
	throw new Error('the core failed: unreachable')
})
jest.unstable_mockModule('baileys-core', () => ({ ...core, advanceSession }))

// The helpers load the library too, so they also have to come after the mock.
const { Party, text } = await import('./helpers.js')
const { createAddress, decrypt, encrypt, processPreKeyBundle } = await import('../src/index.js')
const a = createAddress('alice', 1)
const b = createAddress('bob', 2)

it('leaves a message to the full operation when the core crashes on the short way', async () => {
	const alice = new Party('alice')
	const bob = new Party('bob')
	await processPreKeyBundle(alice.store(), b, bob.bundle())
	await decrypt(bob.store(), a, await encrypt(alice.store(), b, text('open')))
	await decrypt(alice.store(), b, await encrypt(bob.store(), a, text('reply')))
	advanceSession.mockClear()
	alice.commits = []

	const message = await encrypt(alice.store(), b, text('sent'))
	expect(advanceSession).toHaveBeenCalledTimes(1)
	expect(alice.commits).toHaveLength(1)
	expect(await decrypt(bob.store(), a, message)).toEqual(text('sent'))
	expect(advanceSession).toHaveBeenCalledTimes(2)
	await expect(decrypt(bob.store(), a, message)).rejects.toMatchObject({ code: 'DUPLICATE_MESSAGE' })
})
