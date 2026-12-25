import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compareResult, makeReport, median } from './report.mjs'

const side = (results, errors = {}) => ({ results, errors })
const report = (base, head, names = ['a'], baseNames = names) =>
	makeReport({ base, head, caseNames: { head: names, base: baseNames } })

test('the median of an even number of values is between the two in the middle', () => {
	assert.equal(median([4, 1, 3, 2]), 2.5)
	assert.equal(median([3, 1, 2]), 2)
})

test('5% more work or allocation is worse, and 5% less is better', () => {
	for (const metric of ['instructions', 'allocated']) {
		assert.equal(compareResult(metric, [1000], [1050]).verdict, 'worse')
		assert.equal(compareResult(metric, [1000], [950]).verdict, 'better')
		assert.equal(compareResult(metric, [1000], [1010]).verdict, undefined)
	}
})

test('one more store call is worse, also when there was none', () => {
	assert.equal(compareResult('storeCalls', [200], [201]).verdict, 'worse')
	assert.equal(compareResult('storeCalls', [0], [1]).verdict, 'worse')
	assert.equal(compareResult('storeCalls', [0], [0]).verdict, undefined)
})

test('a time is worse only if it is in every pair, even if the ranges of both sides overlap', () => {
	const base = [10, 20, 10, 20]
	assert.equal(compareResult('block', base, [16, 31, 16, 31]).verdict, 'worse')
	assert.equal(compareResult('block', base, [16, 19, 16, 31]).verdict, undefined)
	assert.equal(compareResult('block', base, [14, 28, 14, 28]).verdict, undefined)
})

test('a package that was renamed is shown as new and as removed', () => {
	const { text, worse } = report(
		side({ size: { 'npm package old': [1024] } }),
		side({ size: { 'npm package new': [2048] } }),
		[]
	)
	assert.match(text, /\| npm package new \| - \| 2\.0 KB \| new \|/)
	assert.match(text, /\| npm package old \| 1\.0 KB \| - \| removed \|/)
	assert.deepEqual(worse, [])
})

test('a case that was renamed is shown as new, with a comparison, and as removed', () => {
	const results = { allocated: { new: [1024] } }
	const { text } = report(side(results), side(results), ['new'], ['old'])
	assert.match(text, /\| new \(new case\) \| not measured \| 1\.0 KB \(\+0\.0%\) \|/)
	assert.match(text, /\| old \| case removed \|/)
})

test('a case that fails on one side is named with its reason', () => {
	const measured = side({ allocated: { a: [1024] } })
	const failed = side({}, { a: 'wrong result' })
	assert.match(
		report(measured, failed).text,
		/1 of 1 cases fail with this change[^]*\*\*a\*\* fails with this change: wrong result[^]*\| a \| ❌ failed \|/
	)
	assert.match(report(failed, measured).text, /\*\*a\*\* can't run on the base[^]*wrong result[^]*1\.0 KB \(new\)/)
})

test('a base without benchmarks does not make every case new', () => {
	const results = { allocated: { a: [1024] } }
	assert.doesNotMatch(makeReport({ base: side(results), head: side(results), caseNames: { head: ['a'] } }).text, /new/)
})

test('what is worse is counted, marked and listed', () => {
	const { text, worse } = report(side({ allocated: { a: [1024] } }), side({ allocated: { a: [2048] } }))
	assert.match(text, /1 of 1 results are worse/)
	assert.match(text, /2\.0 KB \(\+100\.0% 🔺\)/)
	assert.deepEqual(worse, ['a: allocated 1.0 KB -> 2.0 KB'])
})
