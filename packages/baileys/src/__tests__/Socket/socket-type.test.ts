import type makeWASocket from '../../Socket'
import type { makeCommunitiesSocket } from '../../Socket/communities'
import type { WASocket } from '../../Types'

/** What the socket layers return, as TypeScript infers it, plus what `makeWASocket` adds. */
type Inferred = ReturnType<typeof makeCommunitiesSocket> & Pick<WASocket, 'status'>
type Missing<A, B> = Exclude<keyof A, keyof B>
type Assignable<A, B> = [A] extends [B] ? true : false
type Mismatched = {
	[K in keyof WASocket]: Assignable<Inferred[K], WASocket[K]> extends true
		? Assignable<WASocket[K], Inferred[K]> extends true
			? never
			: K
		: K
}[keyof WASocket]

/** Compiles only when `T` is `never`, and names the offending members otherwise. */
const none = <T extends never>(): T[] => []

// these are checked by the compiler: a member added to a layer must be added to its WASocket* type too
describe('WASocket', () => {
	it('lists every member the socket has, and no others', () => {
		expect(none<Missing<Inferred, WASocket>>()).toEqual([])
		expect(none<Missing<WASocket, Inferred>>()).toEqual([])
	})

	it('has the same types as the implementation', () => {
		expect(none<Mismatched>()).toEqual([])
	})

	it('is what makeWASocket returns', () => {
		const same: Assignable<ReturnType<typeof makeWASocket>, WASocket> = true
		expect(same).toBe(true)
	})

	it('can still be passed where a plain record is expected', () => {
		// an interface could not: it has no implicit index signature
		const plain: Assignable<WASocket, Record<string, unknown>> = true
		expect(plain).toBe(true)
	})
})
