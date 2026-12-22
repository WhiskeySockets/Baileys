/**
 * Makes every test in the current describe block see the given runtime: a Bun version, or `undefined`
 * for Node. Lets both runtimes' branches be tested on either one.
 */
export const pretendRuntime = (bunVersion: string | undefined) => {
	const original = process.versions.bun
	const set = (version: string | undefined) => {
		if (version === undefined) {
			delete process.versions.bun
		} else {
			process.versions.bun = version
		}
	}

	beforeEach(() => set(bunVersion))
	afterEach(() => set(original))
}

/** Makes media uploads go through fetch, as on runtimes other than Node and Bun, so tests can mock them */
export const uploadThroughFetch = () => {
	const globals = globalThis as { Deno?: unknown }
	beforeEach(() => {
		globals.Deno = {}
	})
	afterEach(() => {
		delete globals.Deno
	})
}
