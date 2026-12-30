import assert from 'node:assert/strict'
import { test } from 'node:test'
import { renewBufferPool, resetPeak, runCases } from './measure.mjs'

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

test('small buffers start at the same place of a new block, whatever was allocated before', () => {
	const places = [0, 1, 5000, 20_000, 32_000].map(size => {
		const before = Buffer.allocUnsafe(8).buffer
		Buffer.allocUnsafe(size)
		renewBufferPool()
		const { buffer, byteOffset } = Buffer.allocUnsafe(8)
		assert.notEqual(buffer, before)
		return byteOffset
	})
	assert.equal(new Set(places).size, 1)
})
