// Prints one report for the numbers that one or more runs of compare.mjs saved:
//   node benchmarks/summary.mjs <file>...
//   node benchmarks/summary.mjs --all <folder> --commits <base>..<head>
// The second one is for the workflow: the folder has a `numbers-<index>/numbers.json` for each of parts.mjs.
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { parts } from './parts.mjs'
import { makeReport, selectRuns } from './report.mjs'

/** The exit code is 1 if a case fails with the change, or if a number is missing. */
export const print = options => {
	const { text, isBroken } = makeReport(options)
	console.log(text)
	if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text)
	if (isBroken) process.exitCode = 1
}

const read = file => JSON.parse(readFileSync(file, 'utf8'))

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: { all: { type: 'string' }, commits: { type: 'string' } }
	})
	const files = parts.map((_, index) => join(values.all ?? '', `numbers-${index}`, 'numbers.json'))
	const byPart = files.map(file => (existsSync(file) ? read(file) : undefined))
	print(values.all ? selectRuns(parts, byPart, values.commits) : { runs: positionals.map(read) })
}
