import { jest } from '@jest/globals'
import * as cryptoModule from 'crypto'

/** The real functions, copied first: in Bun the import itself points to the mock once that is registered. */
const crypto = { ...cryptoModule }

/** What the next ID takes as its 16 random bytes; undefined for real ones. */
let nextRandom: Buffer | undefined

jest.unstable_mockModule('crypto', () => ({
	...crypto,
	randomBytes: (size: number) => (nextRandom ? Buffer.from(nextRandom.subarray(0, size)) : crypto.randomBytes(size)),
	randomFillSync: (target: Buffer, offset: number, size: number) => {
		if (!nextRandom) return crypto.randomFillSync(target, offset, size)
		nextRandom.copy(target, offset, 0, size)
		return target
	}
}))

const { generateMessageIDV2 } = await import('../../Utils/generics')

const USERS = [
	[undefined, ''],
	['not a jid', ''],
	['5511999999999:3@s.whatsapp.net', '5511999999999'],
	['111111111111111:3@lid', '111111111111111'],
	// the end of a long user part gives way to the random bytes
	['12345678901234567890@s.whatsapp.net', '12345678901234567890']
] as const

describe('generateMessageIDV2', () => {
	afterEach(() => {
		nextRandom = undefined
		jest.restoreAllMocks()
	})

	it.each(USERS)('hashes the time, the user and 16 random bytes for %s', (userId, user) => {
		// the last time needs more than 32 bits
		for (const seconds of [0, 1_766_620_800, 0xffffffff, 0x100000005]) {
			jest.spyOn(Date, 'now').mockReturnValue(seconds * 1000 + 999)
			nextRandom = crypto.randomBytes(16)

			const time = Buffer.alloc(8)
			time.writeBigUInt64BE(BigInt(seconds))
			const name = Buffer.alloc(20)
			if (user) name.write(user + '@c.us')
			const hash = crypto
				.createHash('sha256')
				.update(Buffer.concat([time, name, nextRandom]))
				.digest('hex')

			expect(generateMessageIDV2(userId)).toBe('3EB0' + hash.slice(0, 18).toUpperCase())
		}
	})

	it.each(USERS)('makes a new ID each time for %s', userId => {
		const ids = Array.from({ length: 50 }, () => generateMessageIDV2(userId))
		for (const id of ids) expect(id).toMatch(/^3EB0[0-9A-F]{18}$/)
		expect(new Set(ids).size).toBe(ids.length)
	})
})
