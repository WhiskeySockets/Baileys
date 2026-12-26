import assert from 'node:assert/strict'
import { test } from 'node:test'
import { addCases, compareResult, escapeCommand, makeReport, median, MEMORY, METRICS } from './report.mjs'

const samples = (metric, value) => Array.from({ length: METRICS[metric].samples }, () => value)

/** One side with every number that is needed. */
const side = (names = ['a'], packages = { 'npm package baileys': [1024] }) => ({
	results: {
		...Object.fromEntries(
			['instructions', 'allocated', 'storeCalls', 'block'].map(metric => [
				metric,
				Object.fromEntries(names.map(name => [name, samples(metric, 1024)]))
			])
		),
		memory: { [MEMORY]: samples('memory', 1024) },
		size: packages
	},
	errors: {}
})
const report = (base, head, names = ['a'], baseNames = names, skipped = []) =>
	makeReport({ base, head, caseNames: { head: names, base: baseNames }, skipped })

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

test('complete results are compared', () => {
	const { text, worse, isBroken } = report(side(), side())
	assert.match(text, /None of the 6 compared results/)
	assert.deepEqual([worse, isBroken], [[], false])
})

test('what is worse is counted, marked and listed', () => {
	const head = side()
	head.results.allocated.a = [2048]
	const { text, worse, isBroken } = report(side(), head)
	assert.match(text, /1 of 6 compared results are worse/)
	assert.match(text, /2\.0 KB \(\+100\.0% 🔺\)/)
	assert.deepEqual([worse, isBroken], [['a: allocated 1.0 KB -> 2.0 KB'], false])
})

test('a package that was renamed is shown as new and as removed', () => {
	const { text, worse, isBroken } = report(side(['a'], { old: [1024] }), side(['a'], { new: [2048] }))
	assert.match(text, /\| new \| - \| 2\.0 KB \| new \|/)
	assert.match(text, /\| old \| 1\.0 KB \| - \| removed \|/)
	assert.deepEqual([worse, isBroken], [[], false])
})

test('a case that was renamed is shown as new, with a comparison, and as removed', () => {
	const { text, isBroken } = report(side(['new']), side(['new']), ['new'], ['old'])
	assert.match(text, /\| new \(new case\) \|[^|]*\| 1\.0 KB \(\+0\.0%\) \|/)
	assert.match(text, /\| old \| case removed \|/)
	assert.equal(isBroken, false)
})

test('a base without benchmarks does not make every case new', () => {
	assert.doesNotMatch(makeReport({ base: side(), head: side(), caseNames: { head: ['a'] } }).text, /new/)
})

test('a metric that this machine cannot measure is not missing', () => {
	const [base, head] = [side(), side()]
	delete base.results.instructions
	delete head.results.instructions
	const { text, isBroken } = report(base, head, ['a'], ['a'], ['instructions'])
	assert.match(text, /\| a \| not measured \|/)
	assert.equal(isBroken, false)
})

test('a case that fails with the change fails the job', () => {
	const head = { ...side([]), errors: { a: 'wrong result' } }
	const { text, isBroken } = report(side(), head)
	assert.match(
		text,
		/\*\*a\*\* can't be compared[^\n]*with this change, it fails: wrong result[^]*\| a \| ❌ failed \|/
	)
	assert.equal(isBroken, true)
})

test('a case that fails on the base is reported without a comparison', () => {
	const base = { ...side([]), errors: { a: 'not a function' } }
	const { text, worse, isBroken } = report(base, side())
	assert.match(text, /\*\*a\*\* can't be compared[^\n]*on the base, it fails: not a function/)
	assert.match(text, /1\.0 KB \(not compared\)/)
	assert.deepEqual([worse, isBroken], [[], false])
})

test('one failed run of the base leaves only the times without a comparison', () => {
	const [base, head] = [side(), side()]
	base.results.block.a.pop()
	base.errors.a = 'timed out'
	head.results.block.a = samples('block', 2048)
	const { text, worse, isBroken } = report(base, head)
	assert.match(text, /can't be compared \(longest block\): on the base, it fails: timed out/)
	assert.match(text, /\| 1\.0 KB \(\+0\.0%\) \| 1024 \(\+0\.0%\) \| 2048\.0 ms \(not compared\) \|/)
	assert.deepEqual([worse, isBroken], [[], false])
})

test('numbers that are missing without a reason fail the job, on either side', () => {
	for (const broken of ['base', 'head']) {
		for (const [metric, name] of [
			['instructions', 'a'],
			['allocated', 'a'],
			['storeCalls', 'a'],
			['block', 'a'],
			['memory', MEMORY],
			['size', 'npm package baileys']
		]) {
			const [first, ...rest] = samples(metric, 1024)
			for (const values of [undefined, rest, [NaN, ...rest], [null, ...rest], [first, first, ...rest]]) {
				if (metric === 'size' && values === undefined) continue
				const sides = { base: side(), head: side() }
				sides[broken].results[metric][name] = values
				const { text, worse, isBroken } = report(sides.base, sides.head)
				assert.equal(isBroken, true, `${broken} ${metric} ${values}`)
				assert.match(text, /is not complete[^]*None of the 5 compared results[^]*numbers are missing/)
				assert.deepEqual(worse, [])
			}
		}
	}
})

test('a case is taken only if every round has every number', () => {
	const complete = [{ block: 9 }, { block: 2 }, { block: 1 }]
	const take = measured => {
		const target = { results: { block: {} }, errors: {} }
		addCases(target, measured, ['a'], { rounds: 3, fields: ['block'] }, rounds => ({
			block: Math.min(...rounds.map(({ block }) => block))
		}))
		return target
	}

	assert.deepEqual(take({ a: complete }), { results: { block: { a: [1] } }, errors: {} })
	assert.deepEqual(take({ a: { error: 'broken' } }), { results: { block: {} }, errors: { a: 'broken' } })
	assert.deepEqual(take({ a: { error: '' } }).errors, { a: 'no reason given' })
	for (const malformed of [
		undefined,
		null,
		{},
		{ b: complete },
		{ a: null },
		{ a: 5 },
		{ a: complete.slice(1) },
		{ a: [...complete, { block: 1 }] },
		{ a: [{}, ...complete.slice(1)] },
		{ a: [...complete.slice(0, 2), null] },
		{ a: [...complete.slice(0, 2), { block: null }] },
		{ a: [...complete.slice(0, 2), { block: '1' }] }
	]) {
		assert.deepEqual(take(malformed), { results: { block: {} }, errors: {} }, JSON.stringify(malformed))
	}
})

test('names and messages cannot change the layout or add workflow commands', () => {
	const name = 'a | b\n| `c` <img>'
	const head = side([name])
	head.results.allocated[name] = [2048]
	const { text, worse } = report(side([name]), head, [name])
	assert.match(text, /\n\| a \\\| b \\\| \\`c\\` \\<img\\> \| /)
	assert.equal(escapeCommand(worse[0]), 'a | b%0A| `c` <img>: allocated 1.0 KB -> 2.0 KB')
	assert.equal(escapeCommand('100%\r\n::error::x'), '100%25%0D%0A::error::x')
	assert.match(report({ ...side([]), errors: { a: 'x\n| y' } }, side()).text, /it fails: x \\\| y\n/)
})
