// Turns the numbers of both sides into the report of a pull request.
//
// The base is measured twice, as `base` and `again`, and the pull request once, as `head`. Each of these sides is
// `{ results: { [metric]: { [name]: number[] } }, errors: { [name]: message } }`, where an error is a case that failed.
// Numbers that are missing without an error mean that the measurement itself is broken.

const MB = 1024 * 1024
const inMillions = value => `${(value / 1e6).toFixed(value < 1e8 ? 2 : 0)} M`
const inBytes = value => (value < MB ? `${(value / 1024).toFixed(1)} KB` : `${(value / MB).toFixed(2)} MB`)
const inMs = value => `${value.toFixed(value < 10 ? 2 : 1)} ms`
const inCalls = value => String(Math.round(value * 10) / 10)

/** `isExact` is a count that is the same in every run, so any other number is a change. */
export const METRICS = {
	instructions: { title: 'Instructions', format: inMillions },
	firstInstructions: { title: 'Instructions, first run', format: inMillions },
	systemCalls: { title: 'System calls', format: inCalls },
	allocated: { title: 'Allocated', format: inBytes },
	storeCalls: { title: 'Store calls', format: inCalls, isExact: true },
	sqlReads: { title: 'SQL reads', format: inCalls, isExact: true },
	sqlWrites: { title: 'SQL writes', format: inCalls, isExact: true },
	sqlOther: { title: 'Other SQL', format: inCalls, isExact: true },
	commits: { title: 'Commits', format: inCalls, isExact: true },
	pages: { title: 'Pages written', format: inCalls, isExact: true },
	cpu: { title: 'CPU time', format: inMs },
	warmUp: { title: 'CPU time, warm-up', format: inMs },
	duration: { title: 'Duration', format: inMs },
	block: { title: 'Longest block', format: inMs },
	memory: { title: 'Memory', format: inBytes },
	size: { title: 'Package size', format: inBytes }
}

export const MEMORY = {
	idle: '200 connections: process memory, idle',
	peak: '200 connections: process memory, peak while 4000 messages arrive',
	after: '200 connections: process memory, after the messages',
	heapIdle: 'each connection: in use, idle',
	heapAfter: 'each connection: in use, after the messages'
}

const NOT_COVERED = [
	'WhatsApp itself: its server, its limits and the network',
	'other key stores than `useSqliteAuthState`, and databases that wait for the network',
	'500 and more connections, and accounts that run for hours',
	'the start of a process, pairing, calls, channels, communities, status and polls',
	'whether messages can get lost or arrive twice under load: that is for the tests'
]

export const median = values => {
	const sorted = values.toSorted((a, b) => a - b)
	const middle = sorted.length >> 1
	return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

const mean = values => values.reduce((sum, value) => sum + value, 0) / values.length

/**
 * Adds what one run of measure.mjs printed. A case counts only if every round has every number. One that doesn't is
 * left out, so that `makeReport` finds it missing.
 *
 * @param aggregate - turns the rounds into `{ [metric]: number }`. It gets the first `warmUp` ones apart, because those
 * also load and compile code
 */
export const addCases = (side, measured, names, { rounds, warmUp, fields }, aggregate) => {
	for (const name of names) {
		const found = measured?.[name]
		if (typeof found?.error === 'string') {
			side.errors[name] ??= found.error || 'no reason given'
			continue
		}

		const isComplete =
			Array.isArray(found) &&
			found.length === rounds &&
			found.every(round => fields.every(field => Number.isFinite(round?.[field])))
		if (!isComplete) continue
		for (const [metric, value] of Object.entries(aggregate(found.slice(warmUp), found.slice(0, warmUp)))) {
			const values = (side.results[metric] ??= {})
			;(values[name] ??= []).push(value)
		}
	}
}

/** Case names and messages come from the pull request, so they must not change the layout. */
const escapeMarkdown = text => text.replace(/\s+/g, ' ').replace(/[\\|<>`*_[\]]/g, '\\$&')

const relative = (before, after) => (after === before ? 0 : after / before - 1)

/**
 * How many of all pairs of a run of the pull request and one of the base must agree. With 5 runs on each side the same
 * code passes this about once in 750 comparisons, with 6 about once in 4500.
 */
const AGREEMENT = 0.98

/**
 * Compares the runs of the pull request with all runs of the base.
 *
 * @returns `noise` is how far a run of the base was from their middle at most. `verdict` is missing if the numbers
 * could as well come from the same code
 */
export const compareResult = (metric, base, again, head) => {
	const same = [...base, ...again]
	const { isExact } = METRICS[metric]
	const middle = isExact ? mean : median
	const before = middle(same)
	const after = middle(head)
	const change = relative(before, after)
	const noise = Math.max(...same.map(value => Math.abs(relative(before, value))))
	const pairs = head.flatMap(value => same.map(other => Math.sign(value - other)))
	const agree = sign => pairs.filter(pair => pair === sign).length / pairs.length

	const isChange =
		isExact && noise === 0
			? after !== before
			: Math.max(agree(1), agree(-1)) >= AGREEMENT && Math.abs(change) > Math.abs(relative(middle(base), middle(again)))
	return { before, after, change, noise, verdict: isChange ? (after > before ? 'worse' : 'better') : undefined }
}

const MARKS = { worse: ' 🔺', better: ' 🟢' }

const percent = value =>
	value === 0
		? '='
		: Number.isFinite(value)
			? `${value < 0 ? '' : '+'}${(value * 100).toFixed(Math.abs(value) < 0.001 ? 2 : 1)}%`
			: 'was 0'
/** From here on a number is called noisy: only a large change can show in it. */
const NOISY = 0.1
const formatNoise = value => (value ? ` ±${(value * 100).toFixed(1)}%${value > NOISY ? ' noisy' : ''}` : '')

const table = (header, rows) => [
	`| ${header.join(' | ')} |`,
	`| --- |${' ---: |'.repeat(header.length - 1)}`,
	...rows.map(cells => `| ${cells.join(' | ')} |`),
	''
]

const folded = (title, lines) => ['<details>', `<summary>${title}</summary>`, '', ...lines, '</details>', '']

const RUNTIMES = { node: 'Node', bun: 'Bun' }

/**
 * Compares everything that one run of compare.mjs measured.
 *
 * @returns `results` with one entry per number, and `notes` on what can't be compared, by case and reason
 */
const compareRun = (runtime, { names, metrics, samples, sides }) => {
	const results = []
	const notes = new Map()
	let isBroken = false
	const { base, again, head } = sides

	const isComplete = (side, metric, name) => {
		const values = side.results[metric]?.[name]
		return values?.length === samples[metric] && values.every(Number.isFinite)
	}

	const note = (name, reason, metric) => {
		const key = `**${escapeMarkdown(name)}** (${RUNTIMES[runtime]}): ${reason}`
		notes.set(key, [...(notes.get(key) ?? []), METRICS[metric].title])
	}

	for (const metric of metrics) {
		const packages = [...new Set([head, base].flatMap(side => Object.keys(side.results.size ?? {})))]
		const rows = { memory: Object.values(MEMORY), size: packages }[metric] ?? names
		if (!rows.length) {
			isBroken = true
			note('everything', 'numbers are missing', metric)
		}

		for (const name of rows) {
			// a package can be on one side only
			const isPart = side => metric !== 'size' || (side === head ? head : base).results.size?.[name] !== undefined
			const missing = [
				[head, 'with this change'],
				[base, 'on the base'],
				[again, 'on the base']
			].filter(([side]) => isPart(side) && !isComplete(side, metric, name))
			for (const [side, where] of missing) {
				const error = side.errors[name]
				// a change can add what the base doesn't have yet, but nothing explains numbers that are just not there
				if (error === undefined || side === head) isBroken = true
				note(
					name,
					`${where}, ${error === undefined ? 'numbers are missing' : `it fails: ${escapeMarkdown(error)}`}`,
					metric
				)
			}

			const result = { runtime, name, metric }
			results.push(result)
			const values = [base, again, head].map(side =>
				isComplete(side, metric, name) ? side.results[metric][name] : undefined
			)
			if (values.every(Boolean)) Object.assign(result, compareResult(metric, ...values))
			else if (values[2] && (metric !== 'size' || !isPart(base))) result.after = median(values[2])
			else if (values[0] && !isPart(head)) result.before = median(values[0])
			else result.isMissing = true
		}
	}

	return { results, notes, isBroken }
}

const describe = ({ metric, before, after, change, noise, verdict }) => {
	const { title, format } = METRICS[metric]
	return `${title} ${format(before)} → ${format(after)} (${percent(change)}${noise ? `, noise${formatNoise(noise)}` : ''})${MARKS[verdict]}`
}

/** One line per case, the largest change first. */
const list = results => {
	const byCase = Map.groupBy(results, ({ runtime, name }) => `**${escapeMarkdown(name)}** (${RUNTIMES[runtime]})`)
	const size = changes => Math.max(...changes.map(({ change }) => Math.abs(change)))
	return [...byCase]
		.toSorted(([, a], [, b]) => size(b) - size(a))
		.map(([name, changes]) => `- ${name}: ${changes.map(describe).join('; ')}`)
}

const formatCell = result => {
	if (!result) return ''
	const { metric, before, after, change, noise, verdict, isMissing } = result
	const { format } = METRICS[metric]
	if (isMissing) return '❌'
	if (change === undefined) return after === undefined ? 'removed' : `${format(after)} (not compared)`
	if (before === 0 && after === 0) return '-'
	return `${format(after)} (${percent(change)}${formatNoise(noise)})${MARKS[verdict] ?? ''}`
}

/**
 * @param runs - what the runs of compare.mjs saved
 * @param commits - what was compared, as a sentence
 * @param expected - how many runs there should be
 * @returns the text for the job summary, everything that changed, and whether a case or a number is missing
 */
export const makeReport = ({ runs, commits, expected = runs.length }) => {
	const compared = runs.flatMap(({ runtimes }) =>
		Object.entries(runtimes).map(([runtime, run]) => ({ runtime, ...compareRun(runtime, run) }))
	)
	const results = compared.flatMap(({ results }) => results)
	const notes = compared.flatMap(({ notes }) => [...notes].map(([key, metrics]) => `- ${key} (${metrics.join(', ')})`))
	const isIncomplete = runs.length !== expected
	const isBroken = isIncomplete || !runs.length || compared.some(({ isBroken }) => isBroken)
	const changes = verdict => results.filter(result => result.verdict === verdict && result.metric !== 'size')
	const [worse, better] = [changes('worse'), changes('better')]
	const total = results.filter(({ change, metric }) => change !== undefined && metric !== 'size').length

	const { cases = [], baseCases } = runs[0] ?? {}
	const label = name => `${escapeMarkdown(name)}${baseCases && !baseCases.includes(name) ? ' (new case)' : ''}`
	const removed = (baseCases ?? []).filter(name => !cases.includes(name))
	const sizes = results.filter(({ metric }) => metric === 'size')

	const tables = [...new Set(results.map(({ runtime }) => runtime))].flatMap(runtime => {
		const own = results.filter(result => result.runtime === runtime && result.metric !== 'size')
		const inRun = own.filter(({ metric }) => metric !== 'memory')
		const metrics = Object.keys(METRICS).filter(metric => inRun.some(result => result.metric === metric))
		const rows = Map.groupBy(inRun, ({ name }) => name)
		return [
			`#### ${RUNTIMES[runtime]} ${escapeMarkdown(runs.find(({ runtimes }) => runtimes[runtime]).runtimes[runtime].version)}`,
			'',
			...(rows.size
				? table(
						['Case', ...metrics.map(metric => METRICS[metric].title)],
						[...rows].map(([name, cells]) => [
							label(name),
							...metrics.map(metric => formatCell(cells.find(cell => cell.metric === metric)))
						])
					)
				: []),
			...(own.length > inRun.length
				? table(
						['Memory', 'This PR'],
						own.filter(({ metric }) => metric === 'memory').map(result => [result.name, formatCell(result)])
					)
				: [])
		]
	})

	const text = [
		'### Benchmarks',
		'',
		...(commits ? [commits, ''] : []),
		...(isBroken ? ['**❌ A case fails or numbers are missing, so this comparison is not complete.**', ''] : []),
		...(isIncomplete ? [`- ${runs.length} of ${expected} measurements arrived. Look at the jobs that failed.`] : []),
		...notes,
		...(notes.length || isIncomplete ? [''] : []),
		`**${worse.length} worse and ${better.length} better**, of ${total} results. Every change beyond the noise of the base is listed. None blocks the pull request.`,
		'',
		...(worse.length ? ['#### Worse', '', ...list(worse), ''] : []),
		...(better.length ? ['#### Better', '', ...list(better), ''] : []),
		...(sizes.length
			? [
					'#### Size of the npm packages',
					'',
					...sizes.map(result => `- ${escapeMarkdown(result.name)}: ${formatSize(result)}`),
					''
				]
			: []),
		'#### Not covered',
		'',
		`No change in the list doesn't mean that there is none: a small one can be inside the noise. Nothing here measures ${NOT_COVERED.join('; ')}.`,
		'',
		...(removed.length ? [`Cases that this change removes: ${removed.map(escapeMarkdown).join(', ')}.`, ''] : []),
		...folded('All results: this PR, the change, and ± the noise of the base', tables),
		'[How to read this](https://github.com/WhiskeySockets/Baileys/blob/master/packages/baileys/benchmarks/README.md)',
		''
	].join('\n')
	return { text, worse, better, isBroken }
}

const formatSize = ({ before, after, change, isMissing }) => {
	if (isMissing) return '❌'
	if (before === undefined) return `${inBytes(after)} (new)`
	if (after === undefined) return `${inBytes(before)} (removed)`
	return change ? `${inBytes(before)} → ${inBytes(after)} (${percent(change)})` : `${inBytes(after)} (no change)`
}
