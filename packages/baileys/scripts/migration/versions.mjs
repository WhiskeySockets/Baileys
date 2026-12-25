// Every published release a user can be upgrading from. Keep in sync with
// src/__tests__/Migration/versions.ts when adding a release.
import { join } from 'node:path'

export const ALL_VERSIONS = [
	'6.7.24',
	// accidental 2025-03 publish from 6.7.15-era code; what `^6` resolves to
	'6.17.16',
	'7.0.0-rc.1',
	'7.0.0-rc.2',
	'7.0.0-rc.3',
	'7.0.0-rc.4',
	'7.0.0-rc.5',
	'7.0.0-rc.6',
	'7.0.0-rc.7',
	'7.0.0-rc.8',
	'7.0.0-rc.9',
	'7.0.0-rc10',
	'7.0.0-rc11',
	'7.0.0-rc12',
	'7.0.0-rc13',
	'7.0.0-rc14',
	'7.0.0',
	'7.0.1',
	'7.0.2',
	'7.3.0'
]

/** Releases whose state must also survive a rollback (current build writes, old build reads). */
export const ROLLBACK_VERSIONS = ALL_VERSIONS.filter(v => v.startsWith('7.'))

/** Layout produced by install-versions.mjs: one npm prefix per version. */
export const packageDirFor = (scratch, version) => join(scratch, version, 'node_modules', 'baileys')
