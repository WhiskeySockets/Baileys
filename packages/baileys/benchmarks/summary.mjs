// Prints one report for the numbers that one or more runs of compare.mjs saved:
//   node benchmarks/summary.mjs [--commits <text>] [--expect <how many files>] <file>...
import { appendFileSync, readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { makeReport } from './report.mjs'

/** The exit code is 1 if a case fails with the change, or if a number is missing. */
export const print = (runs, options) => {
	const { text, isBroken } = makeReport({ runs, ...options })
	console.log(text)
	if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text)
	if (isBroken) process.exitCode = 1
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: { commits: { type: 'string' }, expect: { type: 'string' } }
	})
	print(
		positionals.map(file => JSON.parse(readFileSync(file, 'utf8'))),
		{ commits: values.commits, expected: values.expect && Number(values.expect) }
	)
}
