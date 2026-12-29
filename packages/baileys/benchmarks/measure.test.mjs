import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runCases } from './measure.mjs'

test('stops the batch when a timed-out case still owns the counters', async () => {
	const started = []
	const results = await runCases(
		['done', 'stuck', 'later'],
		name => {
			started.push(name)
			return name === 'stuck' ? new Promise(() => {}) : [1]
		},
		5
	)
	assert.deepEqual(results.done, [1])
	assert.match(results.stuck.error, /still not done/)
	assert.deepEqual(started, ['done', 'stuck'])
})
