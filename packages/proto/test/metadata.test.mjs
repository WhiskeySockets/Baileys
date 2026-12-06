import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import { revision, waVersion } from '../index.js'
import { checkVersion } from '../scripts/check-version.mjs'

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const metadata = JSON.parse(readFileSync(new URL('../metadata.json', import.meta.url), 'utf8'))

describe('revision metadata', () => {
	it('package version, metadata.json, the proto header and index.js agree', async () => {
		const { errors } = await checkVersion()
		assert.deepEqual(errors, [])
	})

	it('the version minor is the revision', () => {
		assert.equal(pkg.version.split('.')[1], String(revision))
		assert.equal(metadata.revision, revision)
	})

	it('exports waVersion as [2, 3000, revision]', () => {
		assert.deepEqual(waVersion, [2, 3000, revision])
	})

	it('rejects a tag for another version', async () => {
		const { errors } = await checkVersion({ tag: 'protococktail@1.0.0' })
		assert.equal(errors.length, 1)
		assert.match(errors[0], /does not match/)
	})
})
