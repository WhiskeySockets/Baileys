import { describe, expect, it } from '@jest/globals'
// @ts-ignore
import * as libsignal from 'libsignal'
import { inspect } from 'util'
import '../../Signal/libsignal'

describe('libsignal session entry logging', () => {
	it('prints only the base key when a session entry is inspected', () => {
		const rootKey = Buffer.alloc(32, 0xa1)
		const privKey = Buffer.alloc(32, 0xa3)
		const baseKey = Buffer.alloc(32, 0x01)
		const session = (libsignal.SessionRecord as any).createEntry()
		session.currentRatchet = {
			rootKey,
			ephemeralKeyPair: { pubKey: Buffer.alloc(32, 0xa2), privKey },
			lastRemoteEphemeralKey: Buffer.alloc(32, 0xa4),
			previousCounter: 0
		}
		session.indexInfo = { baseKey, closed: -1, used: 0, created: 0, remoteIdentityKey: Buffer.alloc(32, 0xa5) }

		// this is what console.info('Closing session:', session) formats
		const output = inspect(session)

		expect(output).toBe(`<SessionEntry [baseKey=${baseKey.toString('base64')}]>`)
		// util.inspect prints buffers as "<Buffer a1 a1 ...>"
		expect(output).not.toContain('a1 a1 a1')
		expect(output).not.toContain('a3 a3 a3')
		expect(output).not.toContain(rootKey.toString('base64'))
		expect(output).not.toContain(privKey.toString('base64'))
	})
})
