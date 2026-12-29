import assert from 'node:assert/strict'
import { test } from 'node:test'
import { resetPeak, runCases } from './measure.mjs'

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

test('the peak covers the process lifetime if Linux refuses a reset', () => {
	assert.equal(
		resetPeak(() => {
			throw Object.assign(new Error('read-only'), { code: 'EROFS' })
		}),
		false
	)
	assert.equal(
		resetPeak(() => {}),
		true
	)
})
