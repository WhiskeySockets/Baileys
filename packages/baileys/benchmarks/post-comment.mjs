// Writes the result of a finished run of the Benchmarks workflow into one comment on its pull request:
//   GH_TOKEN=... GITHUB_REPOSITORY=... node benchmarks/post-comment.mjs --run <id> [--dry-run <file>]
// `--dry-run` writes the comment into a file and changes nothing on GitHub, also if the comment would not be posted.
//
// This has a token that can write, so it must only ever run from the default branch. See benchmark-comment.yml.
import { writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import {
	findArtifacts,
	findComment,
	findPullRequest,
	isLatest,
	makeComment,
	MOST_ZIPPED,
	readNumbers,
	unzip
} from './comment.mjs'
import { parts } from './parts.mjs'

const request = async (path, { method, body } = {}) => {
	const response = await fetch(`${process.env.GITHUB_API_URL ?? 'https://api.github.com'}${path}`, {
		method,
		body: body && JSON.stringify(body),
		headers: { authorization: `Bearer ${process.env.GH_TOKEN}`, accept: 'application/vnd.github+json' }
	})
	if (!response.ok) throw new Error(`GitHub answered ${response.status} for ${path}`)
	return response
}

const github = {
	call: async (path, options) => (await request(path, options)).json(),
	/** Stops as soon as there is more than `most`, whatever size was announced. */
	download: async (path, most) => {
		const chunks = []
		let size = 0
		for await (const chunk of (await request(path)).body) {
			size += chunk.length
			if (size > most) throw new Error('too large')
			chunks.push(chunk)
		}

		return Buffer.concat(chunks)
	}
}

const MOST_PAGES = 30

const listAll = async (call, path, field) => {
	const items = []
	for (let page = 1; page <= MOST_PAGES; page++) {
		const answer = await call(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`)
		const found = field ? answer[field] : answer
		items.push(...found)
		if (found.length < 100) break
	}

	return items
}

const REPORTED = ['success', 'failure', 'cancelled', 'timed_out', 'startup_failure']

/**
 * @param write - gets the comment instead of GitHub. Reasons not to post are only logged then
 * @returns why nothing was posted, or `undefined`
 */
export const postComment = async ({ call, download }, repository, runId, { write, log = console.log } = {}) => {
	const api = `/repos/${repository}`
	const run = await call(`${api}/actions/runs/${runId}`)
	const query = values => new URLSearchParams(values).toString()

	const findReason = async () => {
		if (run.event !== 'pull_request') return 'this run is not for a pull request'
		if (!REPORTED.includes(run.conclusion)) return 'this run has no result, or was started again'
		const sameCommit = query({ event: 'pull_request', head_sha: run.head_sha })
		const runs = await listAll(call, `${api}/actions/workflows/${run.workflow_id}/runs?${sameCommit}`, 'workflow_runs')
		if (!isLatest(run, runs)) return 'a later run measures this commit'
	}

	const findPull = async () => {
		const owner = run.head_repository?.owner.login
		if (!owner) return
		const sameBranch = query({ state: 'open', head: `${owner}:${run.head_branch}` })
		return findPullRequest(run, await listAll(call, `${api}/pulls?${sameBranch}`))
	}

	const pull = await findPull()
	const artifacts = findArtifacts(parts, await listAll(call, `${api}/actions/runs/${runId}/artifacts`, 'artifacts'))
	const reason =
		(await findReason()) ??
		(pull ? undefined : 'no single open pull request has this commit as its newest one') ??
		(run.conclusion === 'success' && !artifacts.some(Boolean) ? 'only documentation changed' : undefined)
	if (reason) {
		log(`No comment: ${reason}.`)
		if (!write) return reason
	}

	const byPart = await Promise.all(
		artifacts.map(async (artifact, index) => {
			if (!artifact) return
			try {
				if (artifact.size_in_bytes > MOST_ZIPPED) throw new Error('too large')
				const numbers = readNumbers(unzip(await download(`${api}/actions/artifacts/${artifact.id}/zip`, MOST_ZIPPED)))
				if (numbers.commits && !numbers.commits.endsWith(`..${run.head_sha}`)) throw new Error('from another commit')
				return numbers
			} catch (error) {
				// what it says can have text of the artifact in it, and a line can be a command for GitHub Actions
				log(`${parts[index].name} can't be used: ${JSON.stringify(String(error.message))}`)
			}
		})
	)
	const [newest] = [...byPart.keys()]
		.filter(index => byPart[index])
		.toSorted((a, b) => artifacts[b].id - artifacts[a].id)
	const body = makeComment({ parts, byPart, commits: byPart[newest]?.commits, run })
	if (write) {
		write(body)
		return
	}

	const old = findComment(await listAll(call, `${api}/issues/${pull.number}/comments`))
	if (old) await call(`${api}/issues/comments/${old.id}`, { method: 'PATCH', body: { body } })
	else await call(`${api}/issues/${pull.number}/comments`, { method: 'POST', body: { body } })
	log(`${old ? 'Updated' : 'Wrote'} the comment on #${pull.number}.`)
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
	const { values } = parseArgs({ options: { run: { type: 'string' }, 'dry-run': { type: 'string' } } })
	if (!/^\d+$/.test(values.run)) throw new Error('--run needs the number of a run')
	const file = values['dry-run']
	await postComment(github, process.env.GITHUB_REPOSITORY, values.run, {
		write: file && (body => writeFileSync(file, body))
	})
}
