import { openInMemory } from '../TestUtils/signal-side'

const ALICE = '9111:5@lid'
const BOB = '9222:7@lid'

describe('a session that is set up again on top of the old one', () => {
	it.each([false, true])('still reads messages that were on their way (lidLayout: %s)', async lidLayout => {
		const alice = openInMemory(lidLayout)
		const bob = openInMemory(lidLayout, '222:7@s.whatsapp.net', BOB)
		const hello = await alice.encrypt(BOB, 'hello', await bob.bundle())
		expect(await bob.decrypt(ALICE, hello)).toBe('hello')
		expect(await alice.decrypt(BOB, await bob.encrypt(ALICE, 'hi'))).toBe('hi')

		const toAlice = [await bob.encrypt(ALICE, 'one'), await bob.encrypt(ALICE, 'two')]
		const toBob = await alice.encrypt(BOB, 'three')
		expect(toAlice.map(({ type }) => type)).toEqual(['msg', 'msg'])
		const resent = await alice.encrypt(BOB, 'again', await bob.bundle())
		expect(resent.type).toBe('pkmsg')

		expect(await alice.decrypt(BOB, toAlice[0]!)).toBe('one')
		expect(await bob.decrypt(ALICE, resent)).toBe('again')
		expect(await bob.decrypt(ALICE, toBob)).toBe('three')
		expect(await alice.decrypt(BOB, toAlice[1]!)).toBe('two')
		expect(await alice.decrypt(BOB, await bob.encrypt(ALICE, 'four'))).toBe('four')
		expect(await bob.decrypt(ALICE, await alice.encrypt(BOB, 'five'))).toBe('five')
	})
})
