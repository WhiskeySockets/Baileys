// Makes the comment on a pull request out of what its benchmark jobs saved. post-comment.mjs sends it.
//
// Those jobs ran code of the pull request, so nothing they saved can be trusted. Only numbers and names of a narrow form
// get through, and names are shown as code, where GitHub makes no links, mentions or HTML out of them.
import { inflateRawSync } from 'node:zlib'
import {
	compareRuns,
	describeCommits,
	formatSize,
	GUIDE,
	MARKS,
	MEMORY,
	METRICS,
	NOISY,
	percent,
	RUNTIMES,
	selectRuns,
	table
} from './report.mjs'

export const CASE_NAME = /^[a-z][a-z0-9-]{0,30}: [a-zA-Z0-9 ,()+-]{1,90}$/
const PACKAGE_NAME = /^(@[a-z0-9-]{1,40}\/)?[a-z0-9-]{1,60}$/
const COMMITS = /^[0-9a-f]{40}\.\.[0-9a-f]{40}$/
const MOST_CASES = 200
const MOST_SAMPLES = 20

export const MOST_ZIPPED = 1024 * 1024
const MOST_UNZIPPED = 4 * MOST_ZIPPED

/** Reads the only file of an artifact into memory. Nothing is written to the disk. */
export const unzip = zip => {
	const end = zip.lastIndexOf(Buffer.from('PK\x05\x06'))
	if (end < 0) throw new Error('not a zip file')
	const entry = zip.readUInt32LE(end + 16)
	const isOnlyEntry = zip.readUInt16LE(end + 10) === 1 && zip.readUInt32LE(entry) === 0x02014b50
	const name = zip.toString('latin1', entry + 46, entry + 46 + zip.readUInt16LE(entry + 28))
	if (!isOnlyEntry || name !== 'numbers.json') throw new Error('not only numbers.json')
	const size = zip.readUInt32LE(entry + 20)
	const header = zip.readUInt32LE(entry + 42)
	const start = header + 30 + zip.readUInt16LE(header + 26) + zip.readUInt16LE(header + 28)
	const data = zip.subarray(start, start + size)
	const method = zip.readUInt16LE(entry + 10)
	if (method !== 0 && method !== 8) throw new Error('unknown compression')
	return (method ? inflateRawSync(data, { maxOutputLength: MOST_UNZIPPED }) : data).toString('utf8')
}

const check = (isValid, what) => {
	if (!isValid) throw new Error(`${what} is not valid`)
}

const isObject = value => typeof value === 'object' && value !== null && !Array.isArray(value)

/** A copy without a prototype, so that no name finds something that isn't a number. */
const copy = (value, what, most, isKey, copyValue) => {
	check(isObject(value), what)
	const entries = Object.entries(value)
	check(entries.length <= most && entries.every(([key]) => isKey(key)), what)
	return Object.assign(
		Object.create(null),
		Object.fromEntries(entries.map(([key, item]) => [key, copyValue(item, key)]))
	)
}

const isMetric = key => Object.hasOwn(METRICS, key)
const isCase = name => typeof name === 'string' && CASE_NAME.test(name)
const isMemory = name => Object.values(MEMORY).includes(name)
const isPackage = name => PACKAGE_NAME.test(name)

const copyNames = (names, what) => {
	check(Array.isArray(names) && names.length <= MOST_CASES && names.every(isCase), what)
	return [...new Set(names)]
}

const copyNumbers = values => {
	const isNumber = value => Number.isFinite(value) && value >= 0 && value < 1e15
	check(Array.isArray(values) && values.length <= MOST_SAMPLES && values.every(isNumber), 'a list of numbers')
	return [...values]
}

const copySide = side => {
	check(isObject(side), 'a side')
	return {
		results: copy(side.results, 'results', 20, isMetric, (byName, metric) =>
			copy(byName, metric, MOST_CASES, { memory: isMemory, size: isPackage }[metric] ?? isCase, copyNumbers)
		),
		// the reason is text of the pull request, so it stays in the job summary
		errors: copy(side.errors, 'errors', MOST_CASES, isCase, () => 'it fails')
	}
}

/** Takes the known fields out of what compare.mjs saved. Throws if one of them isn't what it should be. */
export const readNumbers = text => {
	const saved = JSON.parse(text)
	check(isObject(saved), 'the file')
	const { commits, cases, baseCases, runtimes } = saved
	check(commits === undefined || (typeof commits === 'string' && COMMITS.test(commits)), 'commits')
	return {
		commits,
		cases: copyNames(cases, 'cases'),
		baseCases: baseCases === undefined ? undefined : copyNames(baseCases, 'the cases of the base'),
		runtimes: copy(
			runtimes,
			'runtimes',
			2,
			key => Object.hasOwn(RUNTIMES, key),
			runtime => {
				check(isObject(runtime) && isObject(runtime.sides), 'a runtime')
				const { names, metrics, samples, sides } = runtime
				check(
					Array.isArray(metrics) && metrics.every(metric => typeof metric === 'string' && isMetric(metric)),
					'metrics'
				)
				return {
					names: copyNames(names, 'names'),
					metrics: [...new Set(metrics)],
					samples: copy(samples, 'samples', 20, isMetric, count => {
						check(Number.isInteger(count) && count > 0 && count <= MOST_SAMPLES, 'a number of samples')
						return count
					}),
					sides: { base: copySide(sides.base), again: copySide(sides.again), head: copySide(sides.head) }
				}
			}
		)
	}
}

/** The comment of an earlier run is found by this. */
export const MARKER = '<!-- baileys-benchmarks -->'

/** So many cases that are worse, and that are better, are always visible. Other changes are folded, up to the second number. */
const MOST_VISIBLE = 10
const MOST_FOLDED = 150

const code = name => `\`${name}\``
const count = (number, one) => `${number} ${one}${number === 1 ? '' : 's'}`

const makeRow = ({ runtime, name, metric, before, after, change, noise, verdict }) => {
	const { title, format } = METRICS[metric]
	const what = `${metric === 'memory' ? name : `${code(name)}: ${title}`} (${RUNTIMES[runtime]})`
	return [what, format(before), format(after), `${percent(change)}${MARKS[verdict]}${noise > NOISY ? ' noisy' : ''}`]
}

const makeTable = results => table(['What', 'Base', 'This PR', 'Change'], results.map(makeRow))

const describeVerdict = ({ worse, better, total, problems, isBroken }, { parts, missing, conclusion }) => {
	const numbers = [
		better.length && `${better.length} better`,
		worse.length && `${worse.length} worse`,
		`${total - better.length - worse.length} unchanged`
	]
		.filter(Boolean)
		.join(', ')
	if (!isBroken && conclusion === 'success') {
		return better.length + worse.length
			? `Benchmarks: ${numbers}`
			: `Benchmarks: no measurable change in ${count(total, 'result')}`
	}

	const failed = new Set(problems.filter(({ side }) => side === 'head').map(({ name }) => name)).size
	const reason =
		conclusion === 'cancelled'
			? 'the run was cancelled'
			: missing.length
				? `${missing.length} of ${count(parts.length, 'measurement')} failed`
				: failed
					? `${count(failed, 'case')} failed`
					: 'the run failed'
	return `Benchmarks incomplete: ${reason}.${total ? ` The others: ${numbers}` : ' Nothing was compared'}`
}

/**
 * @param byPart - what the jobs saved, by the index in `parts`, after `readNumbers`
 * @param commits - what the last one of them compared
 * @param run - the run of the workflow, as GitHub describes it
 */
export const makeComment = ({ parts, byPart, commits, run }) => {
	const { runs, missing } = selectRuns(parts, byPart, commits)
	const compared = compareRuns({ runs, missing })
	const { sizes, problems, removed } = compared
	const bySize = (a, b) => Math.abs(b.change) - Math.abs(a.change) || 0
	const [worse, better] = [compared.worse.toSorted(bySize), compared.better.toSorted(bySize)]
	// one case can change in many ways, so only the largest of them is visible
	const visible = [worse, better].flatMap(changes =>
		[...Map.groupBy(changes, ({ name }) => name).values()].map(([largest]) => largest).slice(0, MOST_VISIBLE)
	)
	const others = [...worse, ...better].filter(result => !visible.includes(result))
	const folded = others.slice(0, MOST_FOLDED)
	const changedSizes = sizes.filter(
		({ change, isMissing }) => !isMissing && (change === undefined || Math.abs(change) >= 0.001)
	)

	const listProblems = (title, side) => {
		const found = problems.filter(problem => problem.side === side)
		const names = new Set(found.map(({ name, runtime }) => `${code(name)} (${RUNTIMES[runtime]})`))
		return names.size
			? [`${title}: ${[...names].slice(0, 20).join(', ')}${names.size > 20 ? ' and more' : ''}.`, '']
			: []
	}

	return [
		MARKER,
		`**${describeVerdict(compared, { parts, missing, conclusion: run.conclusion })}**`,
		'',
		...(missing.length ? [`Failed: ${missing.join('; ')}.`, ''] : []),
		...listProblems('Failed or without all numbers', 'head'),
		...listProblems('Not compared, because the base has no numbers', 'base'),
		...(visible.length ? makeTable(visible) : []),
		...(folded.length
			? [
					'<details>',
					`<summary>${count(others.length, 'more change')}${others.length > folded.length ? `, the first ${folded.length}` : ''}</summary>`,
					'',
					...makeTable(folded),
					'</details>',
					''
				]
			: []),
		...(changedSizes.length
			? [
					`Size of the npm packages: ${changedSizes.map(size => `${code(size.name)} ${formatSize(size)}`).join(', ')}.`,
					''
				]
			: []),
		...(removed.length ? [`This pull request removes ${count(removed.length, 'case')} from the benchmarks.`, ''] : []),
		commits ? describeCommits(commits) : `The pull request at ${run.head_sha.slice(0, 10)}.`,
		'',
		`[Full report](${run.html_url}) · ${GUIDE}`
	].join('\n')
}

/** The numbers only count for the commit that was measured, so a pull request that has moved on doesn't match. */
export const findPullRequest = (run, pulls) => {
	const found = pulls.filter(
		({ state, head }) =>
			state === 'open' &&
			head.repo !== null &&
			head.repo.id === run.head_repository?.id &&
			head.ref === run.head_branch &&
			head.sha === run.head_sha
	)
	return found.length === 1 ? found[0] : undefined
}

/** The same commit can be measured again, for example after the pull request was closed and opened. */
export const isLatest = (run, runs) =>
	runs.every(
		({ id, head_branch: branch, head_repository: repository }) =>
			id <= run.id || branch !== run.head_branch || repository?.id !== run.head_repository?.id
	)

/** Anyone can write the marker into a comment, so the author counts too. */
export const findComment = comments =>
	comments.find(
		({ user, body }) => user?.login === 'github-actions[bot]' && user.type === 'Bot' && body?.startsWith(MARKER)
	)

/** The newest artifact of each part. An earlier attempt of the run can have left others. */
export const findArtifacts = (parts, artifacts) => {
	const newestFirst = artifacts.filter(({ expired }) => !expired).toSorted((a, b) => b.id - a.id)
	return parts.map((_, index) => newestFirst.find(({ name }) => name === `numbers-${index}`))
}
