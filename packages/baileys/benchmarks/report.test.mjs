import assert from 'node:assert/strict'
import { test } from 'node:test'
import { addCases, compareResult, LIFETIME_PEAK, makeReport, median, MEMORY, selectRuns } from './report.mjs'

const WORK = ['instructions', 'storeCalls', 'sqlReads', 'cpu']
const SAMPLES = 8
const repeat = (value, count = SAMPLES) => Array.from({ length: count }, () => value)

/** One side with every number that is needed. */
const side = (names = ['a'], packages = { baileys: [1024] }) => ({
	results: {
		...Object.fromEntries(WORK.map(metric => [metric, Object.fromEntries(names.map(name => [name, repeat(1000)]))])),
		memory: Object.fromEntries(Object.values(MEMORY).map(name => [name, repeat(1024)])),
		size: structuredClone(packages)
	},
	errors: {}
})
const run = ({
	base = side(),
	again = side(),
	head = side(),
	names = ['a'],
	cases = names,
	baseCases = cases,
	runtime = 'node'
} = {}) => ({
	cases,
	baseCases,
	runtimes: {
		[runtime]: {
			version: 'v1',
			names,
			metrics: [...WORK, 'memory', 'size'],
			samples: { ...Object.fromEntries([...WORK, 'memory'].map(metric => [metric, SAMPLES])), size: 1 },
			sides: { base, again, head }
		}
	}
})
const report = (options, rest) => makeReport({ runs: [run(options)], ...rest })
const names = results => results.map(({ name, metric }) => `${name} ${metric}`)

test('the median of an even number of values is between the two in the middle', () => {
	assert.equal(median([4, 1, 3, 2]), 2.5)
	assert.equal(median([3, 1, 2]), 2)
})

test('a single call more or less is a change if every run has it', () => {
	const verdict = (before, after) => compareResult('sqlReads', [before, before], [before, before], after).verdict
	assert.equal(verdict(200, [201, 201]), 'worse')
	assert.equal(verdict(200, [199, 199]), 'better')
	assert.equal(verdict(0, [1, 1]), 'worse')
	assert.equal(verdict(0, [0, 0]), undefined)
	// a timer can add a call to one of the runs. The table still shows it
	assert.equal(verdict(200, [200, 201]), undefined)
	assert.equal(compareResult('sqlReads', [200, 200], [200, 200], [200, 201]).after, 200.5)
})

test('calls that differ between runs of the base are not exact', () => {
	assert.equal(compareResult('pages', [97, 100], [97, 97], [100, 97]).verdict, undefined)
	assert.equal(compareResult('pages', [97, 100], [97, 97], [120, 121]).verdict, 'worse')
})

test('a change below 3% is one if the base repeats well enough', () => {
	const base = [1000, 1001, 1000, 999, 1000, 1001, 1000, 999]
	const after = percent => base.map(value => value * (1 + percent / 100))
	for (const metric of ['instructions', 'cpu', 'memory']) {
		assert.equal(compareResult(metric, base, base, after(1)).verdict, 'worse')
		assert.equal(compareResult(metric, base, base, after(-1)).verdict, 'better')
		assert.equal(compareResult(metric, base, base, after(0)).verdict, undefined)
	}
})

test('one run of the base that went wrong does not hide a change', () => {
	const verdict = (base, head, metric = 'cpu') => compareResult(metric, base, repeat(10, 6), repeat(head, 6)).verdict
	const spike = [10, 10, 10, 10, 10, 15]
	assert.equal(verdict(spike, 14.5), 'worse')
	assert.equal(verdict([10, 10, 10, 10, 10, 5], 5.5), 'better')
	assert.equal(verdict(spike, 14.5, 'sqlReads'), 'worse')
	assert.equal(compareResult('sqlReads', spike, repeat(10, 6), repeat(14.5, 6)).before, 10)
	// two of them are noise, and so is a gap that is small next to the other runs
	assert.equal(verdict([10, 10, 10, 10, 15, 15], 14.5), undefined)
	assert.equal(verdict([8, 10, 10, 10, 10.2, 15], 10.5), undefined)
	assert.equal(verdict(spike, 10), undefined)
})

test('a tiny change is only listed if it is a call', () => {
	const verdict = metric => compareResult(metric, repeat(10_000), repeat(10_000), repeat(10_001)).verdict
	assert.deepEqual([verdict('allocated'), verdict('sqlReads')], [undefined, 'worse'])
})

test('a change inside the noise of the base is none', () => {
	const base = [90, 110, 95, 105, 92, 108, 98, 102]
	const { verdict, noise } = compareResult(
		'cpu',
		base,
		base.toReversed(),
		base.map(value => value * 1.03)
	)
	assert.equal(verdict, undefined)
	assert(noise > 0.09 && noise < 0.11)
})

test('it does not matter which run of the base came first', () => {
	const verdict = (base, again) => compareResult('pages', base, again, [100, 100]).verdict
	assert.equal(verdict([0, 0], [1, 1]), 'worse')
	assert.equal(verdict([1, 1], [0, 0]), 'worse')
})

test('a run without any numbers fails the job', () => {
	const empty = run()
	empty.runtimes.node.metrics = []
	assert.equal(makeReport({ runs: [empty] }).isBroken, true)
})

test('a change is no larger than the noise if both runs of the base differ as much', () => {
	assert.equal(compareResult('cpu', repeat(100), repeat(110), repeat(130)).verdict, 'worse')
	assert.equal(compareResult('cpu', repeat(100), repeat(120), repeat(121)).verdict, undefined)
})

test('a number that hardly repeats is called noisy', () => {
	const textOf = lowest => {
		const base = side()
		base.results.cpu.a = [lowest, ...repeat(1000, SAMPLES - 1)]
		return report({ base, again: base }).text
	}

	assert.doesNotMatch(textOf(950), /noisy/)
	assert.match(textOf(500), /±50\.0% noisy/)
})

test('complete results are compared', () => {
	const { text, worse, better, isBroken } = report()
	assert.match(text, /\*\*0 worse and 0 better\*\*, of 9 results/)
	assert.match(text, /#### Not covered/)
	assert.deepEqual([worse, better, isBroken], [[], [], false])
})

test('what is worse and what is better is listed apart, with its numbers', () => {
	const head = side(['a', 'b'])
	head.results.sqlReads.a = repeat(1001)
	head.results.cpu.b = repeat(500)
	const sides = { base: side(['a', 'b']), again: side(['a', 'b']), head, names: ['a', 'b'] }
	const { text, worse, better, isBroken } = report(sides)
	assert.match(text, /\*\*1 worse and 1 better\*\*/)
	assert.match(text, /#### Worse\n\n- \*\*a\*\* \(Node\): SQL reads 1000 → 1001 \(\+0\.10%\) 🔺\n/)
	assert.match(text, /#### Better\n\n- \*\*b\*\* \(Node\): CPU time 1000\.0 ms → 500\.0 ms \(-50\.0%\) 🟢\n/)
	assert.deepEqual([names(worse), names(better), isBroken], [['a sqlReads'], ['b cpu'], false])
})

test('a gain in one runtime does not hide a loss in the other', () => {
	const [faster, slower] = [side(), side()]
	faster.results.cpu.a = repeat(500)
	slower.results.cpu.a = repeat(2000)
	const { text } = makeReport({ runs: [run({ head: faster }), run({ head: slower, runtime: 'bun' })] })
	assert.match(text, /#### Worse\n\n- \*\*a\*\* \(Bun\)[^]*#### Better\n\n- \*\*a\*\* \(Node\)/)
})

test('parts of the cases from several machines make one table', () => {
	const part = name =>
		run({ base: side([name]), again: side([name]), head: side([name]), names: [name], cases: ['a', 'b'] })
	const { text } = makeReport({ runs: [part('a'), part('b')] })
	assert.equal(text.match(/#### Node/g).length, 1)
	assert.doesNotMatch(text, /new case|removes/)
})

test('a measurement that did not arrive fails the job', () => {
	const { text, isBroken } = report({}, { missing: ['time on Bun'] })
	assert.match(text, /not complete[^]*- \*\*time on Bun\*\*: this job failed/)
	assert.equal(isBroken, true)
	assert.equal(makeReport({ runs: [] }).isBroken, true)
})

test('only what was measured for these commits is compared, and they are named', () => {
	const commitsOf = digit => `${digit.repeat(40)}..${'f'.repeat(40)}`
	const byPart = ['a', 'b'].map(digit => ({ ...run(), commits: commitsOf(digit) }))
	const { runs, missing } = selectRuns([{ name: 'one' }, { name: 'two' }, { name: 'three' }], byPart, commitsOf('b'))
	assert.deepEqual([runs, missing], [[byPart[1]], ['one', 'three']])
	assert.match(makeReport({ runs }).text, /at \[`ffffffffff`\][^\n]*merged into \[`bbbbbbbbbb`\]/)
})

test('a package that was renamed is shown as new and as removed', () => {
	const base = side(['a'], { old: [1024] })
	const { text, isBroken } = report({ base, again: base, head: side(['a'], { new: [2048] }) })
	assert.match(text, /- new: 2\.0 KB \(new\)/)
	assert.match(text, /- old: 1\.0 KB \(removed\)/)
	assert.equal(isBroken, false)
})

test('a package that is missing in the second run of the base is not a new one', () => {
	const again = side()
	again.results.size = {}
	const { text, isBroken } = report({ again })
	assert.equal(isBroken, true)
	assert.match(text, /- baileys: ❌/)
})

test('the size of a package is always shown', () => {
	assert.match(report({ head: side(['a'], { baileys: [1025] }) }).text, /- baileys: 1\.0 KB → 1\.0 KB \(\+0\.10?%\)/)
	assert.match(report().text, /- baileys: 1\.0 KB \(no change\)/)
})

test('cases that only one side has are named', () => {
	const { text, isBroken } = report({ baseCases: ['old'] })
	assert.match(text, /\| a \(new case\) \|/)
	assert.match(text, /Cases that this change removes: old\./)
	assert.equal(isBroken, false)
	assert.doesNotMatch(report({ baseCases: null }).text, /new case/)
})

test('a case that fails with the change fails the job', () => {
	const { text, isBroken } = report({ head: { ...side([]), errors: { a: 'wrong result' } } })
	assert.match(text, /\*\*a\*\* \(Node\): with this change, it fails: wrong result \(Instructions, [^\n]*\)/)
	assert.match(text, /\| a \| ❌ \|/)
	assert.equal(isBroken, true)
})

test('a case that fails on the base is reported without a comparison', () => {
	const base = { ...side([]), errors: { a: 'not a function' } }
	const { text, worse, isBroken } = report({ base, again: base })
	assert.match(text, /\*\*a\*\* \(Node\): on the base, it fails: not a function/)
	assert.match(text, /1000 \(not compared\)/)
	assert.deepEqual([worse, isBroken], [[], false])
})

test('a lifetime peak is labelled separately and never compared with a reset peak', () => {
	const saved = run()
	const { base, again, head } = saved.runtimes.node.sides
	for (const side of [base, again, head]) {
		side.results.memory[LIFETIME_PEAK] = side.results.memory[MEMORY.peak]
		delete side.results.memory[MEMORY.peak]
	}

	const report = makeReport({ runs: [saved] })
	assert.equal(report.isBroken, false)
	assert.match(report.text, /lifetime peak/)
	assert.doesNotMatch(report.text, /peak while/)
	saved.runtimes.node.sides.head = side()
	assert.equal(makeReport({ runs: [saved] }).isBroken, true)
})

test('a missing sample count and missing values make the report incomplete', () => {
	const saved = run()
	delete saved.runtimes.node.samples.instructions
	delete saved.runtimes.node.sides.head.results.instructions
	assert.equal(makeReport({ runs: [saved] }).isBroken, true)
})

test('numbers that are missing without a reason fail the job, on every side', () => {
	for (const broken of ['base', 'again', 'head']) {
		for (const [metric, name] of [...WORK.map(metric => [metric, 'a']), ['memory', MEMORY.idle], ['size', 'baileys']]) {
			const count = metric === 'size' ? 1 : SAMPLES
			for (const values of [
				undefined,
				repeat(1, count - 1),
				repeat(1, count + 1),
				[...repeat(1, count - 1), NaN],
				[...repeat(1, count - 1), null]
			]) {
				if (metric === 'size' && values === undefined) continue
				const sides = { base: side(), again: side(), head: side() }
				sides[broken].results[metric][name] = values
				const { text, worse, isBroken } = report(sides)
				assert.equal(isBroken, true, `${broken} ${metric} ${values}`)
				assert.match(text, /is not complete[^]*numbers are missing/)
				assert.deepEqual(worse, [])
			}
		}
	}
})

test('a case is taken only if every round has every number', () => {
	const complete = [{ block: 9 }, { block: 2 }, { block: 1 }]
	const take = measured => {
		const target = { results: {}, errors: {} }
		addCases(target, measured, ['a'], { rounds: 3, warmUp: 1, fields: ['block'] }, rounds => ({
			block: Math.min(...rounds.map(({ block }) => block))
		}))
		return target
	}

	assert.deepEqual(take({ a: complete }), { results: { block: { a: [1] } }, errors: {} })
	assert.deepEqual(take({ a: { error: 'broken' } }), { results: {}, errors: { a: 'broken' } })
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
		assert.deepEqual(take(malformed), { results: {}, errors: {} }, JSON.stringify(malformed))
	}
})

test('names and messages cannot change the layout', () => {
	const name = 'a | b\n| `c` <img>'
	const head = side([name])
	head.results.cpu[name] = repeat(2000)
	const { text } = report({ base: side([name]), again: side([name]), head, names: [name] })
	assert.match(text, /- \*\*a \\\| b \\\| \\`c\\` \\<img\\>\*\* \(Node\): CPU/)
	const base = { ...side([]), errors: { a: 'x\n| y' } }
	assert.match(report({ base, again: base }).text, /it fails: x \\\| y \(/)
})
