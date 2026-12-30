import { expect, it, jest } from '@jest/globals'
import { LTHashAntiTampering } from 'baileys-core'
import * as crypto from 'crypto'

const hkdfSync = jest.fn(() => {
	throw new Error('hkdf unavailable')
})

jest.unstable_mockModule('crypto', () => ({
	...crypto,
	hkdfSync
}))

const { ltHashSubtractThenAdd } = await import('../../Utils/app-state-native')

it('falls back to baileys-core when hkdfSync throws on Bun, and never calls it on Node', () => {
	const core = new LTHashAntiTampering()
	const base = crypto.randomBytes(128)
	const sub = [crypto.randomBytes(32)]
	const add = [crypto.randomBytes(32)]

	expect(Buffer.from(ltHashSubtractThenAdd(base, sub, add))).toEqual(Buffer.from(core.subtractThenAdd(base, sub, add)))

	if (process.versions.bun) {
		expect(hkdfSync).toHaveBeenCalledTimes(1)
	} else {
		expect(hkdfSync).not.toHaveBeenCalled()
	}
})
