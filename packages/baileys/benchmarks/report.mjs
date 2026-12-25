// Turns the numbers of both sides into the report of a pull request.
//
// One side is `{ results: { [metric]: { [name]: number[] } }, errors: { [name]: message } }`. The values of
// `block` come in pairs: value 3 of the base and value 3 of the head were measured right after each other.

const MB = 1024 * 1024
const inMillions = value => `${(value / 1e6).toFixed(value < 1e8 ? 2 : 0)} M`
const inBytes = value => (value < MB ? `${(value / 1024).toFixed(1)} KB` : `${(value / MB).toFixed(2)} MB`)

/** `limit` is how much more than the base is pointed out. The guide says how much unchanged code differs. */
const METRICS = {
	instructions: { title: 'Instructions', limit: 0.03, format: inMillions },
	allocated: { title: 'Allocated', limit: 0.03, format: inBytes },
	storeCalls: { title: 'Store calls', limit: 0, format: String },
	block: { title: 'Longest block', limit: 0.25, format: value => `${value.toFixed(1)} ms` },
	memory: { title: 'Memory', limit: 0.03, format: inBytes },
	size: { title: 'Package size', limit: 0.01, format: inBytes }
}
const CASE_METRICS = ['instructions', 'allocated', 'storeCalls', 'block']
const TOTAL_METRICS = ['memory', 'size']

export const median = values => {
	const sorted = values.toSorted((a, b) => a - b)
	const middle = sorted.length >> 1
	return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

const relative = (before, after) => (after === before ? 0 : after / before - 1)

/** @returns undefined if neither side has the result, and no `change` if only one has it */
export const compareResult = (metric, before, after) => {
	const { limit } = METRICS[metric]
	if (!before && !after) return undefined
	if (!before || !after) return { before: before && median(before), after: after && median(after) }
	const changes = after.map((value, index) => relative(before[index], value))
	// A time depends on what else the machine does, so both sides of a pair are compared with each other, and
	// one lucky pair is enough to say nothing. The other results are the same in every run.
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
 * @returns the text for the job summary, and what is worse
 */
export const makeReport = ({ base, head, caseNames }) => {
	const compared = (metric, name) => compareResult(metric, base.results[metric]?.[name], head.results[metric]?.[name])
	const namesOf = metrics => [
		...new Set([head, base].flatMap(side => metrics.flatMap(metric => Object.keys(side.results[metric] ?? {}))))
	]
	const worse = []
	let total = 0
	const note = (name, metric, result) => {
		if (result.change === undefined) return
		total++
		if (result.verdict !== 'worse') return
		const { title, format } = METRICS[metric]
		worse.push(`${name}: ${title.toLowerCase()} ${format(result.before)} -> ${format(result.after)}`)
	}

	const caseRows = [...new Set([...caseNames.head, ...(caseNames.base ?? [])])].map(name => {
		if (!caseNames.head.includes(name)) return [name, 'case removed', '', '', '']
		const label = caseNames.base && !caseNames.base.includes(name) ? `${name} (new case)` : name
		if (head.errors[name]) return [label, '❌ failed', '', '', '']
		const cells = CASE_METRICS.map(metric => {
			const result = compared(metric, name)
			if (!result) return 'not measured'
			note(name, metric, result)
			if (result.before === 0 && result.after === 0) return '-'
			const value = result.after ?? result.before
			return `${METRICS[metric].format(value)} (${formatChange(result)})`
		})
		return [label, ...cells]
	})

	const totalRows = TOTAL_METRICS.flatMap(metric =>
		namesOf([metric]).map(name => {
			const result = compared(metric, name)
			note(name, metric, result)
			const show = value => (value === undefined ? '-' : METRICS[metric].format(value))
			return [name, show(result.before), show(result.after), formatChange(result)]
		})
	)

	const failures = [
		...Object.entries(head.errors).map(([name, error]) => `- **${name}** fails with this change: ${error}`),
		...Object.entries(base.errors)
			.filter(([name]) => !head.errors[name])
			.map(([name, error]) => `- **${name}** can't run on the base, so there is nothing to compare with: ${error}`)
	]
	const failed = Object.keys(head.errors).length
	const summary = [
		failed ? `**${failed} of ${caseNames.head.length} cases fail with this change** and were not compared.` : '',
		worse.length
			? `**${worse.length} of ${total} results are worse than on the base branch** (🔺). This does not block the pull request.`
			: `None of the ${total} compared results is clearly worse than on the base branch.`
	]
		.filter(Boolean)
		.join(' ')
	const text = [
		'### Benchmarks',
		'',
		summary,
		'',
		...(failures.length ? [...failures, ''] : []),
		...table(['Case', ...CASE_METRICS.map(metric => METRICS[metric].title)], caseRows),
		...table(['', 'Base', 'This PR', 'Change'], totalRows),
		'Instructions, allocated bytes and store calls are counted and hardly change between runs. The longest block of the event loop is a time and depends on the machine: read it as a hint. [How to read this](https://github.com/WhiskeySockets/Baileys/blob/master/packages/baileys/benchmarks/README.md)',
		''
	].join('\n')
	return { text, worse }
}
