// Compares two built checkouts on this machine: memory, the longest event-loop block, and package size.
//   node benchmarks/compare.mjs --base <packages/baileys of the base> [--head <packages/baileys>] [--rounds 5]
// The result is only reported. The exit code is not 0 only when something could not be measured.
import { execFile } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { OWN_PACKAGE } from './library.mjs'

const run = promisify(execFile)

const { values: options } = parseArgs({
	options: {
		base: { type: 'string' },
		head: { type: 'string', default: OWN_PACKAGE },
		rounds: { type: 'string', default: '5' }
	}
})
if (!options.base) throw new Error('--base is missing: the packages/baileys folder of a built checkout to compare with')
const rounds = Number(options.rounds)
if (!Number.isInteger(rounds) || rounds < 1) throw new Error('--rounds must be a whole number of at least 1')

const sides = { base: resolve(options.base), head: resolve(options.head) }

/** How much worse a result must be before it is pointed out. Unchanged code stays below this in CI. */
const LIMITS = { KB: 0.03, ms: 0.15, 'package KB': 0.01 }

const measure = async (scenario, packageDir) => {
	const script = fileURLToPath(new URL('measure.mjs', import.meta.url))
	const { stdout } = await run(process.execPath, ['--expose-gc', script, scenario, packageDir], { timeout: 120_000 })
	return JSON.parse(stdout)
}

const results = new Map()
const add = (name, unit, side, value) => {
	if (!results.has(name)) results.set(name, { unit, base: [], head: [] })
	results.get(name)[side].push(value)
}

for (let round = 0; round < rounds; round++) {
	// whichever side goes first may find the machine in another state, so they take turns
	for (const side of round % 2 ? ['head', 'base'] : ['base', 'head']) {
		for (const [scenario, unit] of [
			['blocks', 'ms'],
			['memory', 'KB']
		]) {
			for (const [name, value] of Object.entries(await measure(scenario, sides[side]))) add(name, unit, side, value)
		}
	}
}

for (const [side, packageDir] of Object.entries(sides)) {
	for (const folder of ['baileys', 'core', 'libsignal', 'proto']) {
		const cwd = join(packageDir, '..', folder)
		const { stdout } = await run('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd })
		const [{ name, size }] = JSON.parse(stdout)
		add(`npm package ${name}`, 'package KB', side, size / 1024)
	}
}

const median = values => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)]
const format = (value, unit) => `${value.toFixed(value < 100 ? 1 : 0)} ${unit.split(' ').at(-1)}`

const rows = [...results].map(([name, { unit, base, head }]) => {
	const before = median(base)
	const after = median(head)
	const change = after / before - 1
	// a real change shows in every round, an unlucky moment of the machine does not
	const isWorse = change > LIMITS[unit] && Math.min(...head) > Math.max(...base)
	const isBetter = -change > LIMITS[unit] && Math.max(...head) < Math.min(...base)
	return { name, unit, base, head, before, after, change, verdict: isWorse ? '🔺 worse' : isBetter ? '🟢 better' : '' }
})

const worse = rows.filter(({ verdict }) => verdict.includes('worse'))
const report = [
	'### Memory, event loop and package size',
	'',
	worse.length
		? `**${worse.length} of ${rows.length} results are worse than on the base branch.** This does not block the pull request.`
		: 'Nothing is measurably worse than on the base branch.',
	'',
	'| | Base | This PR | Change | |',
	'| --- | ---: | ---: | ---: | --- |',
	...rows.map(
		({ name, unit, before, after, change, verdict }) =>
			`| ${name} | ${format(before, unit)} | ${format(after, unit)} | ${change < 0 ? '' : '+'}${(change * 100).toFixed(1)}% | ${verdict} |`
	),
	'',
	'Times are the longest that the event loop was blocked in one go, so lower is better. How to read this: `packages/baileys/benchmarks/README.md`.',
	''
].join('\n')

console.log(report)
console.log(JSON.stringify(rows.map(({ name, base, head }) => ({ name, base, head }))))
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report)
if (process.env.GITHUB_ACTIONS) {
	for (const { name, before, after, unit } of worse) {
		console.log(`::warning title=Benchmark got worse::${name}: ${format(before, unit)} -> ${format(after, unit)}`)
	}
}
