import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals'
import { mkdir, mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'

type WeakRefLike = { deref: () => object | undefined; dead?: boolean }

/**
 * The registry cleanup runs from a FinalizationRegistry callback, which a
 * test cannot schedule through the real garbage collector. Mocking WeakRef
 * and FinalizationRegistry before the module loads lets the test fire that
 * callback at the exact moment a reopen is still initializing.
 */
describe('useSingleFileAuthState registry cleanup', () => {
	let dir: string
	let file: string
	let weakRefs: WeakRefLike[]
	let finalizerCallback: ((filePath: string) => void) | undefined
	const globals = globalThis as Record<string, unknown>
	const originalWeakRef = globals.WeakRef
	const originalFinalizationRegistry = globals.FinalizationRegistry

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), 'baileys-single-file-auth-registry-'))
		file = join(dir, 'auth.json')
		weakRefs = []
		finalizerCallback = undefined
		class MockWeakRef {
			dead = false
			private readonly target: object

			constructor(target: object) {
				this.target = target
				weakRefs.push(this)
			}

			deref(): object | undefined {
				return this.dead ? undefined : this.target
			}
		}

		class MockFinalizationRegistry {
			constructor(callback: (filePath: string) => void) {
				finalizerCallback = callback
			}

			register(): void {}
		}

		globals.WeakRef = MockWeakRef
		globals.FinalizationRegistry = MockFinalizationRegistry
	})

	afterEach(async () => {
		globals.WeakRef = originalWeakRef
		globals.FinalizationRegistry = originalFinalizationRegistry
		await rm(dir, { recursive: true, force: true })
	})

	it('does not drop the shared entry while a reopen is initializing', async () => {
		let useSingleFileAuthState: typeof import('../../Utils/use-single-file-auth-state').useSingleFileAuthState
		await jest.isolateModulesAsync(async () => {
			;({ useSingleFileAuthState } = await import('../../Utils/use-single-file-auth-state'))
		})

		const first = await useSingleFileAuthState!(file, { flushDelayMs: 60_000 })
		await first.state.keys.set({ 'lid-mapping': { pn: 'lid' } })

		// The reopen blocks on the previous owner's failing flush, so it is
		// still initializing when the previous owner is collected.
		await mkdir(`${file}.temp`)
		const reopening = useSingleFileAuthState!(file)
		await new Promise(resolve => setImmediate(resolve))
		for (const ref of weakRefs) ref.dead = true
		finalizerCallback!(file)
		await expect(reopening).rejects.toThrow()
		await rm(`${file}.temp`, { recursive: true, force: true })

		// The shared entry survived, so this reopen still lands the first
		// owner's pending write instead of reading a stale snapshot.
		const second = await useSingleFileAuthState!(file)
		expect(await second.state.keys.get('lid-mapping', ['pn'])).toEqual({ pn: 'lid' })
	})
})
