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
	KINDS,
	LIFETIME_PEAK,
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
const isMemory = name => name === LIFETIME_PEAK || Object.values(MEMORY).includes(name)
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
	check(isObject(runtimes) && Object.keys(runtimes).length > 0, 'runtimes')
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
				check(isObject(samples) && metrics.every(metric => Object.hasOwn(samples, metric)), 'samples')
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

/** So many cases are always visible, and at least so many of them are better if there are any. The others are folded. */
const MOST_VISIBLE = 8
const BETTER_VISIBLE = 2
const MOST_FOLDED = 100
const MOST_NAMED = 20
/** GitHub refuses a comment of 65536 characters. */
const LONGEST = 65_000

/** Calls that are fewer than this hardly matter, so one more of them is not a large change, also if there were none. */
const FEW = 10

const code = name => `\`${name}\``
const count = (number, one) => `${number} ${one}${number === 1 ? '' : 's'}`
const kindOf = ({ metric }) => METRICS[metric].kind
const isTime = result => kindOf(result) === 'time'

/** How much a change matters. Times are less certain, so another number comes first unless a time changed far more. */
const weigh = result => {
	const { metric, before, after, change } = result
	const isCount = METRICS[metric].isExact || before === 0
	const size = isCount ? Math.abs(after - before) / Math.max(before, FEW) : Math.abs(change)
	return isTime(result) ? size / 2 : size
}

const byWeight = (a, b) => weigh(b) - weigh(a)

/** All that changed in one case, on Node and Bun. Instructions, time and memory of the same work are one change. */
const groupCases = results => {
	const compared = results.filter(({ change }) => change !== undefined)
	// the numbers of idle connections and of those that got messages belong together
	const cases = Map.groupBy(compared, ({ metric, name }) => (metric === 'memory' ? name.split(':')[0] : name))
	return [...cases.values()].map(found => {
		const pick = verdict => found.filter(result => result.verdict === verdict).toSorted(byWeight)
		const [losses, gains] = [pick('worse'), pick('better')]
		return { losses, gains, main: losses[0] ?? gains[0] }
	})
}

/** The largest loss of each kind comes first, so that many of one kind don't hide another. */
const pickVisible = (worse, better) => {
	const largest = KINDS.flatMap(kind => {
		const find = ({ losses }) => losses.find(result => kindOf(result) === kind)
		return worse.filter(find).toSorted((a, b) => byWeight(find(a), find(b)))[0] ?? []
	})
	const losses = [...new Set([...largest, ...worse])].slice(0, MOST_VISIBLE)
	return [losses, better.slice(0, Math.max(BETTER_VISIBLE, MOST_VISIBLE - losses.length))]
}

const byKind = ({ main: a }, { main: b }) => KINDS.indexOf(kindOf(a)) - KINDS.indexOf(kindOf(b)) || byWeight(a, b)

const formatChange = result => `${isTime(result) ? '~' : ''}${percent(result.change)}${MARKS[result.verdict]}`

const makeRow = ({ losses, gains, main }) => {
	const { runtime, name, metric, before, after, noise } = main
	const { title, format } = METRICS[metric]
	// the largest change of each other kind
	const groups = Map.groupBy([...losses, ...gains], result => `${result.verdict} ${KINDS.indexOf(kindOf(result))}`)
	const others = [...groups.keys()]
		.toSorted()
		.toReversed()
		.map(key => groups.get(key)[0])
		.filter(result => result !== main)
		.toSorted((a, b) => KINDS.indexOf(kindOf(a)) - KINDS.indexOf(kindOf(b)))
	return [
		`${metric === 'memory' ? name : `${code(name)}: ${title}`} (${RUNTIMES[runtime]})`,
		format(before),
		format(after),
		`${formatChange(main)}${noise > NOISY ? ' noisy' : ''}`,
		others
			.map(result => {
				const where = result.runtime === runtime ? '' : ` (${RUNTIMES[result.runtime]})`
				return `${result.metric === 'memory' ? result.name.split(': ')[1] : METRICS[result.metric].title}${where} ${formatChange(result)}`
			})
			.join('; ')
	]
}

const makeTable = cases => {
	const [header, line, ...rows] = table(['What', 'Base', 'This PR', 'Change', 'Also changed'], cases.map(makeRow))
	return [header, line.replace(/---: \|$/, '--- |'), ...rows]
}

const formatPackage = size => `${code(size.name)} ${formatSize(size)}`

/**
 * @param byPart - what the jobs saved, by the index in `parts`, after `readNumbers`
 * @param commits - what the last one of them compared
 * @param run - the run of the workflow, as GitHub describes it
 */
export const makeComment = ({ parts, byPart, commits, run }) => {
	const { runs, missing } = selectRuns(parts, byPart, commits)
	const { results, sizes, problems, lost, removed, isBroken } = compareRuns({ runs, missing })
	const cases = groupCases(results)
	const changed = cases.filter(({ main }) => main).toSorted((a, b) => byWeight(a.main, b.main))
	const worse = changed.filter(({ losses }) => losses.length)
	const better = changed.filter(({ losses }) => !losses.length)
	const mixed = worse.filter(({ gains }) => gains.length).length

	const visible = pickVisible(worse, better)
	const folded = [...worse, ...better].filter(found => !visible.flat().includes(found))
	const rows = visible.flatMap(group => group.toSorted(byKind))
	const packages = [...new Map(sizes.map(size => [size.name, size])).values()]
		.filter(({ change, isMissing }) => !isMissing && (change === undefined || Math.abs(change) >= 0.001))
		.toSorted((a, b) => Math.abs(b.change ?? Infinity) - Math.abs(a.change ?? Infinity) || 0)

	const namesOf = side => [
		...new Set(
			problems
				.filter(problem => problem.side === side)
				.map(({ name, runtime }) => `${code(name)} (${RUNTIMES[runtime]})`)
		)
	]
	const [failed, notCompared] = [namesOf('head'), namesOf('base')]

	const findReason = () => {
		if (run.conclusion === 'cancelled') return 'the run was cancelled'
		if (missing.length) return `${missing.length} of ${count(parts.length, 'measurement')} failed`
		if (failed.length) return `${count(new Set(failed.map(name => name.split(' (')[0])).size, 'case')} failed`
		if (lost.length) return `${count(lost.length, 'case')} failed on the base`
		if (isBroken) return 'numbers are missing'
		if (run.conclusion !== 'success') return 'the run failed'
		if (!cases.length) return 'there are no results'
	}

	const reason = findReason()
	const [size] = packages
	const numbers = [
		better.length && `${better.length} better`,
		worse.length > mixed && `${worse.length - mixed} worse`,
		mixed && `${mixed} mixed`,
		changed.length || reason ? `${cases.length - changed.length} unchanged` : 'no measurable change',
		notCompared.length && `${notCompared.length} not compared`,
		size && `npm package ${code(size.name)} ${size.change === undefined ? 'new or removed' : percent(size.change)}`
	]
		.filter(Boolean)
		.join(', ')
	const verdict = reason
		? `Benchmarks incomplete: ${reason}. ${cases.length ? `Of ${count(cases.length, 'case')} with results: ${numbers}` : 'Nothing was compared'}`
		: `Benchmarks of ${count(cases.length, 'case')}: ${numbers}`

	const list = (title, names) =>
		names.length
			? [`${title}: ${names.slice(0, MOST_NAMED).join(', ')}${names.length > MOST_NAMED ? ' and more' : ''}.`, '']
			: []
	const start = [MARKER, `**${verdict}**`, '', ...(missing.length ? [`Failed: ${missing.join('; ')}.`, ''] : [])]
	const end = [describeCommits(run.head_sha, commits?.split('..')[0]), '', `[Full report](${run.html_url}) · ${GUIDE}`]
	const text = [
		...start,
		...list('Failed or without all numbers', failed),
		...list('Not compared, because the base has no numbers', notCompared),
		...(rows.length ? makeTable(rows) : []),
		...([...rows, ...folded].some(({ losses, gains }) => [...losses, ...gains].some(isTime))
			? ['~ Times depend on the machine, so they are less certain than the other numbers.', '']
			: []),
		...(folded.length
			? [
					'<details>',
					`<summary>${count(folded.length, 'more case')}${folded.length > MOST_FOLDED ? `, the first ${MOST_FOLDED}` : ''}</summary>`,
					'',
					...makeTable(folded.slice(0, MOST_FOLDED)),
					'</details>',
					''
				]
			: []),
		...list('Size of the npm packages', packages.map(formatPackage)),
		...(removed.length ? [`This pull request removes ${count(removed.length, 'case')} from the benchmarks.`, ''] : []),
		...end
	].join('\n')
	return text.length < LONGEST ? text : [...start, 'The rest is too long for a comment.', '', ...end].join('\n')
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
