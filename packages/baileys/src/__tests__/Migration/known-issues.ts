import type { FixtureManifest, StoreKind } from './fixtures'

export type KnownIssueContext = {
	manifest: FixtureManifest
	store: StoreKind
	repository: string
}

export type KnownIssue = {
	/** Short slug shown in the test name. */
	id: string
	/** The matrix checks it breaks, as named in migration-matrix.test.ts. */
	checks: string[]
	applies: (ctx: KnownIssueContext) => boolean
	description: string
}

/**
 * Open migration bugs in the current build. Each entry turns the matching
 * matrix cases into `it.failing`: the run stays green while the bug is open and
 * fails as soon as it is fixed, so the entry is removed together with the fix.
 *
 * Never add an entry to make a new regression pass. A newly failing matrix
 * case blocks the release; only bugs that already shipped belong here.
 */
export const KNOWN_ISSUES: KnownIssue[] = []
