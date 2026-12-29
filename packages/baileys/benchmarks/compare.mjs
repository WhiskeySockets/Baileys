// Compares two built checkouts on this machine and prints a report:
//   node benchmarks/compare.mjs --base <packages/baileys of the base> [--head <packages/baileys>]
// A worse result is only reported. The exit code is 1 if this side has a case that fails, or if a number is missing.
import { execFile } from 'node:child_process'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { cases } from './cases.mjs'
import { OWN_PACKAGE } from './library.mjs'
import { addCases, escapeCommand, makeReport, median, MEMORY, METRICS } from './report.mjs'

const run = promisify(execFile)

const { values: options } = parseArgs({
	options: { base: { type: 'string' }, head: { type: 'string', default: OWN_PACKAGE } }
})
if (!options.base) throw new Error('--base is missing: the packages/baileys folder of a built checkout to compare with')

const names = Object.keys(cases)
// valgrind counts instructions. Hosted runners don't offer the counters of the processor.
const HAS_VALGRIND = process.platform === 'linux'

const makeSide = folder => ({
	folder: resolve(folder),
	results: { instructions: {}, allocated: {}, storeCalls: {}, block: {}, memory: {}, size: {} },
	errors: {}
})
const sides = { base: makeSide(options.base), head: makeSide(options.head) }

const add = ({ results }, metric, name, value) => {
	;(results[metric][name] ??= []).push(value)
}

const measure = async (mode, { folder }, { rounds = 1, flags = [], wrapper = [] } = {}) => {
	const script = fileURLToPath(new URL('measure.mjs', import.meta.url))
	const [command, ...args] = [...wrapper, process.execPath, '--expose-gc', ...flags, script, mode, folder, rounds]
	const { stdout } = await run(command, args, { timeout: 600_000, maxBuffer: 64 * 1024 * 1024 })
	return JSON.parse(stdout)
}

// V8 decides by time when it replaces code with a faster version. Here it never does, and runs everything
// on one thread, so that the same code always does the same work.
const STEADY = ['--predictable', '--no-opt', '--no-maglev', '--no-liftoff', '--hash-seed=1', '--random-seed=1']

const countWork = async side => {
	const dumps = mkdtempSync(join(tmpdir(), 'baileys-benchmarks-'))
	const file = join(dumps, 'count')
	// writes the instructions since the last dump at each call of os.getPriority() in measure.mjs
	const valgrind = ['valgrind', '--tool=callgrind', '--dump-before=uv_os_getpriority', `--callgrind-out-file=${file}`]
	const instructionsOf = section =>
		Number(/^totals: (\d+)$/m.exec(readFileSync(`${file}.${2 * section}`, 'latin1'))?.[1])

	const rounds = 4
	const measured = await measure('count', side, { rounds, flags: STEADY, wrapper: HAS_VALGRIND ? valgrind : [] })
	addCases(side, measured, names, { rounds, fields: ['section', 'allocated', 'storeCalls'] }, found => ({
		allocated: median(found.map(({ allocated }) => allocated)),
		storeCalls: median(found.map(({ storeCalls }) => storeCalls)),
		// a timer of Node or of the library can add work to a round, but nothing takes work away
		...(HAS_VALGRIND && { instructions: Math.min(...found.map(({ section }) => instructionsOf(section))) })
	}))
	rmSync(dumps, { recursive: true })
}

const measureTime = async side => {
	const rounds = 6
	addCases(side, await measure('time', side, { rounds }), names, { rounds, fields: ['block'] }, found => ({
		// whatever else the machine does only ever makes a block longer
		block: Math.min(...found.map(({ block }) => block))
	}))
}

const measureMemory = async side => {
	for (let round = 0; round < METRICS.memory.samples; round++) {
		add(side, 'memory', MEMORY, await measure('memory', side))
	}
}

const measurePackages = async side => {
	for (const folder of ['baileys', 'core', 'libsignal', 'proto']) {
		const cwd = join(side.folder, '..', folder)
		if (!existsSync(cwd)) continue
		const { stdout } = await run('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd })
		const [{ name, size }] = JSON.parse(stdout)
		add(side, 'size', `npm package ${name}`, size)
	}
}

// none of this depends on how busy the machine is
await Promise.all(Object.values(sides).flatMap(side => [countWork(side), measureMemory(side), measurePackages(side)]))

for (let pair = 0; pair < METRICS.block.samples; pair++) {
	// whichever side goes first may find the machine in another state, so they take turns
	for (const side of pair % 2 ? [sides.head, sides.base] : [sides.base, sides.head]) await measureTime(side)
}

const baseCases = join(sides.base.folder, 'benchmarks/cases.mjs')
const caseNames = {
	head: names,
	base: existsSync(baseCases) ? Object.keys((await import(pathToFileURL(baseCases).href)).cases) : undefined
}
const { text, worse, isBroken } = makeReport({ ...sides, caseNames, skipped: HAS_VALGRIND ? [] : ['instructions'] })
console.log(text)
console.log(JSON.stringify({ base: sides.base.results, head: sides.head.results }))
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text)
if (process.env.GITHUB_ACTIONS)
	for (const line of worse) console.log(`::warning title=Benchmark got worse::${escapeCommand(line)}`)
if (isBroken) process.exitCode = 1
