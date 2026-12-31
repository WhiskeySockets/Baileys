// Compares two built checkouts on this machine and prints a report:
//   node benchmarks/compare.mjs --base <packages/baileys of the base> [--head <packages/baileys>]
// `--part`, `--runtime`, `--samples`, `--cases <regular expression>` and `--shard 1/2` measure less, and `--save <file>`
// keeps the numbers for summary.mjs, so that several machines can share the work. Each one always measures both sides.
// `--commits <base>..<head>` is saved with them.
// A worse result is only reported. The exit code is 1 if this side has a case that fails, or if a number is missing.
import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { availableParallelism, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { cases } from './cases.mjs'
import { CASE_NAME } from './comment.mjs'
import { OWN_PACKAGE, WARM_UP } from './library.mjs'
import { times } from './people.mjs'
import { addCases, LIFETIME_PEAK, MEMORY, METRICS } from './report.mjs'
import { print } from './summary.mjs'

const run = promisify(execFile)

const { values: options } = parseArgs({
	options: {
		base: { type: 'string' },
		head: { type: 'string', default: OWN_PACKAGE },
		part: { type: 'string', multiple: true, default: ['work', 'calls', 'time', 'memory', 'size'] },
		runtime: { type: 'string', multiple: true, default: ['node'] },
		samples: { type: 'string' },
		cases: { type: 'string', default: '' },
		shard: { type: 'string', default: '1/1' },
		commits: { type: 'string' },
		save: { type: 'string' }
	}
})
if (!options.base) throw new Error('--base is missing: the packages/baileys folder of a built checkout to compare with')

const unusual = Object.keys(cases).filter(name => !CASE_NAME.test(name))
if (unusual.length) throw new Error(`the comment can't show the name of these cases: ${unusual.join(', ')}`)

const [shard, shards] = options.shard.split('/').map(Number)
const names = Object.keys(cases)
	.filter(name => new RegExp(options.cases).test(name))
	.filter((_, index) => index % shards === shard - 1)
// valgrind counts instructions. Hosted runners don't offer the counters of the processor.
const HAS_VALGRIND = process.platform === 'linux'

const makeSide = folder => ({ folder: resolve(folder), results: {}, errors: {} })

/** The base is measured twice, as two sides. What differs between them is not the work of the pull request. */
const makeSides = () => ({ base: makeSide(options.base), again: makeSide(options.base), head: makeSide(options.head) })

const add = ({ results }, metric, name, value) => {
	const values = (results[metric] ??= {})
	;(values[name] ??= []).push(value)
}

// Both engines decide by time when they replace code with a faster version. Here they never do, and run everything
// on one thread, so that the same code does the same work.
// Where things are in memory also changes the work a little. Anything moves them, even the name of the folder, so each
// process has a seed of its own. That makes this luck a part of the noise, and not of the pull request.
const steady = (runtime, seed) =>
	runtime === 'node'
		? {
				flags: [
					'--predictable',
					'--no-opt',
					'--no-maglev',
					'--no-liftoff',
					`--hash-seed=${seed}`,
					`--random-seed=${seed}`
				]
			}
		: { variables: { BUN_JSC_useJIT: '0', BUN_JSC_useConcurrentGC: '0', GIGACAGE_ENABLED: '0' } }

const measure = async (runtime, mode, side, { rounds = 1, flags = [], variables, wrapper = [], seed = 0 } = {}) => {
	const script = fileURLToPath(new URL('measure.mjs', import.meta.url))
	const start = runtime === 'node' ? [process.execPath, '--expose-gc', ...flags] : [runtime]
	const [command, ...args] = [...wrapper, ...start, script, mode, side.folder, rounds]
	// the sides use the same random names for their files, so each has a folder of its own
	const folder = mkdtempSync(join(tmpdir(), 'baileys-benchmarks-'))
	const env = { ...process.env, ...variables, TMPDIR: folder, BENCH_CASES: JSON.stringify(names), BENCH_SEED: seed }
	const { stdout } = await run(command, args, { env, timeout: 900_000, maxBuffer: 64 * 1024 * 1024 }).catch(error => {
		const last = error.stderr?.trim().split('\n').at(-1)
		throw new Error(`${runtime} ${mode} of ${side.folder} ${error.killed ? 'never ended' : 'failed'}: ${last}`)
	})
	rmSync(folder, { recursive: true })
	return JSON.parse(stdout)
}

const countWork = async (runtime, side, seed) => {
	const dumps = mkdtempSync(join(tmpdir(), 'baileys-benchmarks-'))
	const file = join(dumps, 'count')
	// writes what happened since the last dump at each call of os.getPriority() in measure.mjs
	const options = ['--collect-systime=yes', '--dump-before=getpriority', `--callgrind-out-file=${file}`]
	const countsOf = ({ section }) => {
		const dump = readFileSync(`${file}.${2 * section}`, 'latin1')
		// trailing zeros are left out
		const [instructions, systemCalls = 0] = /^totals: (.+)$/m.exec(dump)[1].split(' ').map(Number)
		return { instructions, systemCalls }
	}

	const rounds = 2
	const measured = await measure(runtime, 'count', side, {
		rounds,
		...steady(runtime, seed),
		seed,
		wrapper: HAS_VALGRIND ? ['valgrind', '--tool=callgrind', ...options] : []
	})
	const fields = ['section', 'allocated']
	addCases(side, measured, names, { rounds, warmUp: 1, fields }, ([second], [first]) => ({
		allocated: second.allocated,
		...(HAS_VALGRIND && { ...countsOf(second), firstInstructions: countsOf(first).instructions })
	}))
	rmSync(dumps, { recursive: true })
}

const CALLS = Object.keys(METRICS).filter(metric => METRICS[metric].isExact)

const countCalls = async (runtime, side) => {
	const rounds = 4
	const measured = await measure(runtime, 'calls', side, { rounds })
	addCases(side, measured, names, { rounds, warmUp: 1, fields: CALLS }, found =>
		Object.fromEntries(CALLS.map(call => [call, found.reduce((sum, round) => sum + round[call], 0) / found.length]))
	)
}

/** Whatever else the machine does only ever makes a time longer. A round has only some of them, and 0 for the others. */
const fastest = values => {
	const measured = values.filter(Boolean)
	return measured.length ? Math.min(...measured) : 0
}

const measureTime = async (runtime, side) => {
	const rounds = WARM_UP + 8
	const fields = ['block', 'duration', 'cpu', 'checkpoint']
	const measured = await measure(runtime, 'time', side, { rounds })
	addCases(side, measured, names, { rounds, warmUp: WARM_UP, fields }, (found, first) => ({
		...Object.fromEntries(fields.map(field => [field, fastest(found.map(round => round[field]))])),
		warmUp: first.reduce((sum, { cpu }) => sum + cpu, 0)
	}))
}

const measureMemory = async (runtime, side) => {
	const process = await measure(runtime, 'memory', side)
	const heap = await measure(runtime, 'heap', side)
	add(side, 'memory', MEMORY.idle, process.idle)
	if (process.lifetimePeak !== undefined) add(side, 'memory', LIFETIME_PEAK, process.lifetimePeak)
	else add(side, 'memory', MEMORY.peak, process.peak)
	add(side, 'memory', MEMORY.after, process.after)
	add(side, 'memory', MEMORY.heapIdle, heap.idle)
	add(side, 'memory', MEMORY.heapAfter, heap.after)
}

const measurePackages = async (_, side) => {
	for (const folder of ['baileys', 'core', 'libsignal', 'proto']) {
		const cwd = join(side.folder, '..', folder)
		if (!existsSync(cwd)) continue
		const { stdout } = await run('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd })
		const [{ name, size }] = JSON.parse(stdout)
		add(side, 'size', name, size)
	}
}

/** `atOnce` is how many processes share the machine. Another one would disturb those that measure time. */
const PARTS = {
	work: {
		metrics: ['instructions', 'firstInstructions', 'systemCalls', 'allocated'],
		samples: 5,
		run: countWork,
		atOnce: 4
	},
	calls: { metrics: CALLS, samples: 4, run: countCalls, atOnce: 4 },
	time: { metrics: ['cpu', 'warmUp', 'duration', 'block', 'checkpoint'], samples: 6, run: measureTime, atOnce: 1 },
	memory: { metrics: ['memory'], samples: 6, run: measureMemory, atOnce: 3 },
	size: { metrics: ['size'], samples: 1, run: measurePackages, atOnce: 1 }
}

const takeSamples = async ({ run, atOnce }, runtime, sides, count) => {
	// whichever side goes first may find the machine in another state, so they take turns
	const processes = times(count, sample => sides.map((_, index) => sides[(sample + index) % sides.length]))
		.flat()
		.entries()
	// each one takes the next process from the same list
	const work = async () => {
		for (const [index, side] of processes) await run(runtime, side, index + 1)
	}

	await Promise.all(times(Math.min(atOnce, availableParallelism()), work))
}

/** Bun doesn't tell most of what it allocates. */
const isCounted = (runtime, metric) =>
	metric === 'allocated' ? runtime === 'node' : HAS_VALGRIND || !PARTS.work.metrics.includes(metric)

const measureRuntime = async runtime => {
	const sides = makeSides()
	const metrics = []
	const samples = {}
	// a package has one size
	for (const name of options.part.filter(name => runtime === 'node' || name !== 'size')) {
		const part = PARTS[name]
		const metricsOfPart = part.metrics.filter(metric => isCounted(runtime, metric))
		if (!metricsOfPart.length) {
			console.error(`${runtime} ${name}: not measured, this needs valgrind on Linux`)
			continue
		}

		const count = name === 'size' ? 1 : Number(options.samples ?? part.samples)
		const start = Date.now()
		await takeSamples(part, runtime, Object.values(sides), count)
		for (const metric of part.metrics) samples[metric] = count
		metrics.push(...metricsOfPart)
		console.error(`${runtime} ${name}: ${Math.round((Date.now() - start) / 1000)} s`)
	}

	const { stdout: version } = await run(runtime === 'node' ? process.execPath : runtime, ['--version'])
	return { version: version.trim(), names, metrics, samples, sides }
}

const report = { commits: options.commits, cases: Object.keys(cases), runtimes: {} }
for (const runtime of options.runtime) report.runtimes[runtime] = await measureRuntime(runtime)

const baseCases = join(options.base, 'benchmarks/cases.mjs')
report.baseCases = existsSync(baseCases)
	? Object.keys((await import(pathToFileURL(resolve(baseCases)).href)).cases)
	: undefined

if (options.save) writeFileSync(options.save, JSON.stringify(report))
else print({ runs: [report] })
