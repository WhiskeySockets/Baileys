// Turns the numbers of both sides into the report of a pull request.
//
// One side is `{ results: { [metric]: { [name]: number[] } }, errors: { [name]: message } }`, where an error is a
// case that failed. The values of `block` come in pairs: value 3 of the base and value 3 of the head were measured
// right after each other. Numbers that are missing without an error mean that the measurement itself is broken.

const MB = 1024 * 1024
const inMillions = value => `${(value / 1e6).toFixed(value < 1e8 ? 2 : 0)} M`
const inBytes = value => (value < MB ? `${(value / 1024).toFixed(1)} KB` : `${(value / MB).toFixed(2)} MB`)

/** `limit` is how much more than the base is pointed out, and `samples` is how many numbers each side must have. */
export const METRICS = {
	instructions: { title: 'Instructions', samples: 1, limit: 0.03, format: inMillions },
	allocated: { title: 'Allocated', samples: 1, limit: 0.03, format: inBytes },
	storeCalls: { title: 'Store calls', samples: 1, limit: 0, format: String },
	block: { title: 'Longest block', samples: 8, limit: 0.5, format: value => `${value.toFixed(1)} ms` },
	memory: { title: 'Memory', samples: 3, limit: 0.03, format: inBytes },
	size: { title: 'Package size', samples: 1, limit: 0.01, format: inBytes }
}
const CASE_METRICS = ['instructions', 'allocated', 'storeCalls', 'block']
export const MEMORY = 'memory per idle connection'

export const median = values => {
	const sorted = values.toSorted((a, b) => a - b)
	const middle = sorted.length >> 1
	return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

/**
 * Adds what one run of measure.mjs printed. A case counts only if every round has every number. One that doesn't is
 * left out, so that `makeReport` finds it missing.
 *
 * @param aggregate - turns the rounds into `{ [metric]: number }`, without the first one, which also loads code
 */
export const addCases = (side, measured, names, { rounds, fields }, aggregate) => {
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
		for (const [metric, value] of Object.entries(aggregate(found.slice(1)))) {
			;(side.results[metric][name] ??= []).push(value)
		}
	}
}

/** Case names and messages come from the pull request, so they must not change the layout. */
const escapeMarkdown = text => text.replace(/\s+/g, ' ').replace(/[\\|<>`*_[\]]/g, '\\$&')

/** For the text of a `::warning::` command. */
export const escapeCommand = text => text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')

const relative = (before, after) => (after === before ? 0 : after / before - 1)

/** @returns no `change` if only one side has the result */
export const compareResult = (metric, before, after) => {
	const { limit } = METRICS[metric]
	if (!before || !after) return { before: before && median(before), after: after && median(after) }
	const changes = after.map((value, index) => relative(before[index], value))
	// A time depends on what else the machine does, so both sides of a pair are compared with each other, and
	// one lucky pair is enough to say nothing. The other results are nearly the same in every run.
	const change = metric === 'block' ? median(changes) : relative(median(before), median(after))
	const agree = sign => metric !== 'block' || changes.every(value => value * sign > 0)
	const verdict = change > limit && agree(1) ? 'worse' : change < -limit && agree(-1) ? 'better' : undefined
	return { before: median(before), after: median(after), change, verdict }
}

const MARKS = { worse: ' 🔺', better: ' 🟢' }

const formatChange = ({ before, after, change, verdict }) => {
	if (after === undefined) return 'removed'
	if (before === undefined) return 'new'
	const percent = Number.isFinite(change) ? `${change < 0 ? '' : '+'}${(change * 100).toFixed(1)}%` : 'was 0'
	return `${percent}${MARKS[verdict] ?? ''}`
}

const table = (header, rows) => [
	`| ${header.join(' | ')} |`,
	`| --- |${' ---: |'.repeat(header.length - 1)}`,
	...rows.map(cells => `| ${cells.join(' | ')} |`),
	''
]

/**
 * @param caseNames - the cases that each side defines; the base has none if it is older than the benchmarks
 * @param skipped - metrics that this machine can't measure
 * @returns the text for the job summary, what is worse, and whether a case or a number of this side is missing
 */
export const makeReport = ({ base, head, caseNames, skipped = [] }) => {
	const worse = []
	const notes = []
	let isBroken = false
	let total = 0

	const isComplete = (side, metric, name) => {
		const values = side.results[metric]?.[name]
		return values?.length === METRICS[metric].samples && values.every(Number.isFinite)
	}

	const compare = (metric, name) => {
		const result = compareResult(metric, base.results[metric]?.[name], head.results[metric]?.[name])
		if (result.change === undefined) return result
		total++
		const { title, format } = METRICS[metric]
		if (result.verdict === 'worse') {
			worse.push(`${name}: ${title.toLowerCase()} ${format(result.before)} -> ${format(result.after)}`)
		}

		return result
	}

	/** Says which metrics of a case or package can't be compared, and why. */
	const noteMissing = (name, metrics) => {
		for (const [side, where] of [
			[head, 'with this change'],
			[base, 'on the base']
		]) {
			const missing = metrics.filter(metric => !isComplete(side, metric, name))
			if (!missing.length) continue
			const titles = missing.map(metric => METRICS[metric].title.toLowerCase()).join(', ')
			const error = side.errors[name]
			// a change can add what the base doesn't have yet, but nothing explains numbers that are just not there
			if (error === undefined || side === head) isBroken = true
			const reason = error === undefined ? 'numbers are missing' : `it fails: ${escapeMarkdown(error)}`
			notes.push(`- **${escapeMarkdown(name)}** can't be compared (${titles}): ${where}, ${reason}`)
		}
	}

	const caseMetrics = CASE_METRICS.filter(metric => !skipped.includes(metric))
	const caseRows = [...new Set([...caseNames.head, ...(caseNames.base ?? [])])].map(name => {
		const title = escapeMarkdown(name)
		if (!caseNames.head.includes(name)) return [title, 'case removed', '', '', '']
		const label = caseNames.base && !caseNames.base.includes(name) ? `${title} (new case)` : title
		noteMissing(name, caseMetrics)
		if (head.errors[name] !== undefined) {
			isBroken = true
			return [label, '❌ failed', '', '', '']
		}

		const cells = CASE_METRICS.map(metric => {
			if (skipped.includes(metric)) return 'not measured'
			if (!isComplete(head, metric, name)) return '❌ missing'
			const { format } = METRICS[metric]
			if (!isComplete(base, metric, name)) return `${format(median(head.results[metric][name]))} (not compared)`
			const result = compare(metric, name)
			return result.before === 0 && result.after === 0 ? '-' : `${format(result.after)} (${formatChange(result)})`
		})
		return [label, ...cells]
	})

	const packages = [...new Set([head, base].flatMap(side => Object.keys(side.results.size ?? {})))]
	const totalRows = [['memory', MEMORY], ...packages.map(name => ['size', name])].map(([metric, name]) => {
		const title = escapeMarkdown(name)
		// a package can be on one side only
		const sides = [base, head].filter(side => metric === 'memory' || side.results.size?.[name])
		if (!sides.every(side => isComplete(side, metric, name))) {
			noteMissing(name, [metric])
			return [title, '', '', '❌ missing']
		}

		const result = compare(metric, name)
		const show = value => (value === undefined ? '-' : METRICS[metric].format(value))
		return [title, show(result.before), show(result.after), formatChange(result)]
	})

	const summary = [
		isBroken ? '**❌ A case fails or numbers are missing, so this comparison is not complete.**' : '',
		worse.length
			? `**${worse.length} of ${total} compared results are worse than on the base branch** (🔺). This does not block the pull request.`
			: `None of the ${total} compared results is clearly worse than on the base branch.`
	]
		.filter(Boolean)
		.join(' ')
	const text = [
		'### Benchmarks',
		'',
		summary,
		'',
		...(notes.length ? [...notes, ''] : []),
		...table(['Case', ...CASE_METRICS.map(metric => METRICS[metric].title)], caseRows),
		...table(['', 'Base', 'This PR', 'Change'], totalRows),
		'Instructions, allocated bytes and store calls are counted and hardly change between runs. The longest block of the event loop is a time and depends on the machine: read it as a hint. [How to read this](https://github.com/WhiskeySockets/Baileys/blob/master/packages/baileys/benchmarks/README.md)',
		''
	].join('\n')
	return { text, worse, isBroken }
}
