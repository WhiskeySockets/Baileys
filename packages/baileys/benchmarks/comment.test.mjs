import assert from 'node:assert/strict'
import { test } from 'node:test'
import { crc32, deflateRawSync } from 'node:zlib'
import { findArtifacts, findComment, findPullRequest, isLatest, MARKER, readNumbers, unzip } from './comment.mjs'
import { parts } from './parts.mjs'
import { postComment } from './post-comment.mjs'

const [BASE, HEAD, OLD] = ['b', 'a', 'c'].map(digit => digit.repeat(40))
const NAME = 'socket: receive 100 messages (SQLite)'
const five = value => Array.from({ length: 5 }, () => value)
const side = instructions => ({ results: { instructions: { [NAME]: five(instructions) } }, errors: {} })
const numbers = ({ head = 1e6, ...rest } = {}) => ({
	commits: `${BASE}..${HEAD}`,
	cases: [NAME],
	baseCases: [NAME],
	runtimes: {
		node: {
			version: 'v1.2.3',
			names: [NAME],
			metrics: ['instructions'],
			samples: { instructions: 5 },
			sides: { base: side(1e6), again: side(1e6), head: typeof head === 'number' ? side(head) : head }
		}
	},
	...rest
})

/** A zip file like the ones of upload-artifact, which doesn't put the sizes into the first header. */
const zip = (text, { name = 'numbers.json', entries = 1 } = {}) => {
	const [content, file] = [Buffer.from(text), Buffer.from(name)]
	const data = deflateRawSync(content)
	const header = Buffer.alloc(30)
	header.writeUInt32LE(0x04034b50, 0)
	header.writeUInt16LE(8, 8)
	header.writeUInt16LE(file.length, 26)
	const entry = Buffer.alloc(46)
	entry.writeUInt32LE(0x02014b50, 0)
	entry.writeUInt16LE(8, 10)
	entry.writeUInt32LE(crc32(content), 16)
	entry.writeUInt32LE(data.length, 20)
	entry.writeUInt32LE(content.length, 24)
	entry.writeUInt16LE(file.length, 28)
	const end = Buffer.alloc(22)
	end.writeUInt32LE(0x06054b50, 0)
	end.writeUInt16LE(entries, 10)
	end.writeUInt32LE(header.length + file.length + data.length, 16)
	return Buffer.concat([header, file, data, entry, file, end])
}

const RUN = {
	id: 7,
	workflow_id: 3,
	event: 'pull_request',
	conclusion: 'success',
	head_sha: HEAD,
	head_branch: 'fix',
	head_repository: { id: 50, owner: { login: 'someone' } },
	html_url: 'https://github.com/WhiskeySockets/Baileys/actions/runs/7'
}
const PULL = { number: 12, state: 'open', head: { sha: HEAD, ref: 'fix', repo: { id: 50 } } }
const BOT = { login: 'github-actions[bot]', type: 'Bot' }

/** Answers like GitHub, and keeps what was written. */
const makeGithub = ({
	run = {},
	pulls = [PULL],
	comments = [],
	runs = [],
	files = parts.map(() => zip(JSON.stringify(numbers()))),
	artifacts = files.map((file, index) => ({ id: 100 + index, name: `numbers-${index}`, size_in_bytes: file.length }))
} = {}) => {
	const written = []
	const call = async (path, { method = 'GET', body } = {}) => {
		if (method !== 'GET') return written.push([method, path, body.body])
		const [, answer] = [
			[/\/actions\/runs\/7$/, { ...RUN, ...run }],
			[/\/actions\/workflows\/3\/runs\?/, { workflow_runs: runs }],
			[/\/pulls\?state=open&head=someone%3Afix&/, pulls],
			[/\/actions\/runs\/7\/artifacts\?/, { artifacts }],
			[/\/issues\/12\/comments\?/, comments]
		].find(([pattern]) => pattern.test(path))
		return answer
	}

	return { written, call, download: async path => files[Number(/artifacts\/(\d+)\/zip/.exec(path)[1]) - 100] }
}

const post = async options => {
	const github = makeGithub(options)
	const log = []
	const reason = await postComment(github, 'owner/name', '7', { log: line => log.push(line) })
	const [[method, path, body] = []] = github.written
	assert(github.written.length <= 1)
	return { reason, method, path, body, log, lines: body?.split('\n') }
}

const withPart = file => [file, ...parts.slice(1).map(() => zip(JSON.stringify(numbers())))]

test('a run without changes says so, and names the commits and the run', async () => {
	const { method, path, lines, body } = await post()
	assert.deepEqual([method, path], ['POST', '/repos/owner/name/issues/12/comments'])
	assert.deepEqual(lines.slice(0, 2), [MARKER, `**Benchmarks: no measurable change in ${parts.length} results**`])
	assert.match(body, /at \[`a{10}`\][^\n]*into \[`b{10}`\]/)
	assert.match(body, /\[Full report\]\(https:\/\/github\.com\/WhiskeySockets\/Baileys\/actions\/runs\/7\)/)
	assert.doesNotMatch(body, /1\.2\.3|\| What/)
})

test('each case is visible once, with its largest change', async () => {
	const files = [2e6, 3e6].map(head => zip(JSON.stringify(numbers({ head }))))
	const { body } = await post({ files: [...files, ...withPart().slice(2)] })
	assert.match(body, /\+200\.0% 🔺 \|\n\n<details>\n<summary>1 more change<\/summary>[^]*\+100\.0% 🔺/)
})

test('changes are in one table, worse first', async () => {
	const files = [2e6, 5e5].map(head => zip(JSON.stringify(numbers({ head }))))
	const { lines, body } = await post({ files: [...files, ...withPart().slice(2)] })
	assert.equal(lines[1], `**Benchmarks: 1 better, 1 worse, ${parts.length - 2} unchanged**`)
	const rows = lines.filter(line => line.startsWith('| `'))
	assert.deepEqual(rows, [
		`| \`${NAME}\`: Instructions (Node) | 1.00 M | 2.00 M | +100.0% 🔺 |`,
		`| \`${NAME}\`: Instructions (Node) | 1.00 M | 0.50 M | -50.0% 🟢 |`
	])
	assert.equal(body.match(/\| What/g).length, 1)
})

test('many changes are folded, and the comment stays below the limit of GitHub', async () => {
	const names = Array.from({ length: 200 }, (_, index) => `socket: ${'x'.repeat(80)} ${index}`)
	const all = value => ({
		results: { instructions: Object.fromEntries(names.map(name => [name, five(value)])) },
		errors: {}
	})
	const many = numbers({ cases: names, baseCases: names })
	Object.assign(many.runtimes.node, { names, sides: { base: all(1e6), again: all(1e6), head: all(2e6) } })
	const { body, lines } = await post({ files: parts.map(() => zip(JSON.stringify(many))) })
	assert(body.length < 60_000, `${body.length} characters`)
	assert.equal(lines.filter(line => line.startsWith('| `')).length, 160)
	assert.match(body, /more changes, the first 150/)
})

test('a measurement that is missing is never "no change"', async () => {
	const { lines, body } = await post({ run: { conclusion: 'failure' }, files: withPart(Buffer.from('')) })
	assert.equal(
		lines[1],
		`**Benchmarks incomplete: 1 of ${parts.length} measurements failed. The others: ${parts.length - 1} unchanged**`
	)
	assert.match(body, new RegExp(`Failed: ${parts[0].name}\\.`))
	assert.doesNotMatch(body, /no measurable change/)
})

test('a run that failed or was cancelled is incomplete, also with all numbers or with none', async () => {
	const verdict = async options => (await post(options)).lines[1]
	assert.match(await verdict({ run: { conclusion: 'failure' } }), /incomplete: the run failed\. The others/)
	assert.match(await verdict({ run: { conclusion: 'cancelled' } }), /incomplete: the run was cancelled\./)
	assert.match(
		await verdict({ run: { conclusion: 'failure' }, files: [] }),
		new RegExp(`incomplete: ${parts.length} of ${parts.length} measurements failed\\. Nothing was compared`)
	)
})

test('a case that fails is named, without its message', async () => {
	const head = { results: {}, errors: { [NAME]: '@everyone <img src=x> https://evil.example' } }
	const { lines, body } = await post({
		run: { conclusion: 'failure' },
		files: withPart(zip(JSON.stringify(numbers({ head }))))
	})
	assert.match(lines[1], /incomplete: 1 case failed\./)
	assert.match(body, /Failed or without all numbers: `socket: receive 100 messages \(SQLite\)` \(Node\)\./)
	assert.doesNotMatch(body, /everyone|<img|evil/)
})

test('a case that only fails on the base is no failure', async () => {
	const broken = numbers()
	const failing = { results: {}, errors: { [NAME]: 'not a function' } }
	Object.assign(broken.runtimes.node.sides, { base: failing, again: failing })
	const { lines, body } = await post({ files: withPart(zip(JSON.stringify(broken))) })
	assert.match(lines[1], /no measurable change/)
	assert.match(body, /Not compared, because the base has no numbers: `socket/)
})

test('numbers of an earlier attempt with another base are missing', async () => {
	const files = withPart(zip(JSON.stringify(numbers({ commits: `${OLD}..${HEAD}` }))))
	assert.match((await post({ files })).lines[1], /incomplete: 1 of/)
})

test('numbers of another commit are not used', async () => {
	const files = withPart(zip(JSON.stringify(numbers({ commits: `${BASE}..${OLD}` }))))
	const { lines, body } = await post({ files })
	assert.match(lines[1], /incomplete: 1 of/)
	assert.doesNotMatch(body, /cccc/)
})

test('the old comment is updated, but only one of the bot', async () => {
	const comments = [
		{ id: 1, user: { login: 'someone', type: 'User' }, body: `${MARKER}\nmine` },
		{ id: 2, user: BOT, body: 'something else' },
		{ id: 3, user: { login: 'other[bot]', type: 'Bot' }, body: MARKER },
		{ id: 4, user: BOT, body: `quoted ${MARKER}` },
		{ id: 5, user: null, body: MARKER }
	]
	assert.equal(findComment(comments), undefined)
	assert.equal((await post({ comments })).method, 'POST')
	const { method, path } = await post({ comments: [...comments, { id: 6, user: BOT, body: `${MARKER}\nold` }] })
	assert.deepEqual([method, path], ['PATCH', '/repos/owner/name/issues/comments/6'])
})

test('nothing is posted for other events, unfinished runs, documentation, or a commit that is not the newest', async () => {
	const moved = { ...PULL, head: { ...PULL.head, sha: OLD } }
	for (const [options, reason] of [
		[{ run: { event: 'workflow_dispatch' } }, /not for a pull request/],
		[{ run: { conclusion: null } }, /no result/],
		[{ run: { conclusion: 'action_required' } }, /no result/],
		[{ files: [] }, /only documentation/],
		[{ pulls: [moved] }, /no single open pull request/],
		[{ pulls: [] }, /no single open pull request/],
		[{ pulls: [PULL, { ...PULL, number: 13 }] }, /no single open pull request/],
		[{ run: { head_repository: null } }, /no single open pull request/],
		[{ runs: [{ ...RUN, id: 8 }] }, /a later run/]
	]) {
		const { reason: found, body } = await post(options)
		assert.match(found, reason)
		assert.equal(body, undefined)
	}
})

test('a pull request is found by repository, branch and commit, not by one of them', () => {
	assert.equal(findPullRequest(RUN, [PULL]), PULL)
	for (const head of [{ repo: null }, { repo: { id: 51 } }, { ref: 'other' }, { sha: OLD }]) {
		assert.equal(findPullRequest(RUN, [{ ...PULL, head: { ...PULL.head, ...head } }]), undefined)
	}

	assert.equal(findPullRequest(RUN, [{ ...PULL, state: 'closed' }]), undefined)
})

test('a later run of another branch or repository does not count', () => {
	assert(
		isLatest(RUN, [
			RUN,
			{ ...RUN, id: 6 },
			{ ...RUN, id: 8, head_branch: 'b' },
			{ ...RUN, id: 9, head_repository: { id: 1 } }
		])
	)
	assert(!isLatest(RUN, [RUN, { ...RUN, id: 8 }]))
})

test('the newest artifact of a part is used', () => {
	const make = (id, name, expired = false) => ({ id, name, expired })
	const found = findArtifacts(
		[{ name: 'one' }, { name: 'two' }],
		[
			make(1, 'numbers-0'),
			make(5, 'numbers-0'),
			make(9, 'numbers-0', true),
			make(6, 'numbers-2'),
			make(7, 'numbers-1x')
		]
	)
	assert.deepEqual(
		found.map(artifact => artifact?.id),
		[5, undefined]
	)
})

test('only one small file is unpacked', () => {
	assert.equal(unzip(zip('{"a":1}')), '{"a":1}')
	for (const file of [
		zip('{}', { name: '../numbers.json' }),
		zip('{}', { entries: 2 }),
		zip('0'.repeat(5 * 1024 * 1024)),
		zip('{}').subarray(0, 40),
		zip('{}').subarray(30),
		Buffer.alloc(0),
		Buffer.from('PK\x05\x06')
	]) {
		assert.throws(() => unzip(file))
	}
})

test('an artifact that announces too much is not downloaded', async () => {
	const files = withPart(zip(JSON.stringify(numbers())))
	const artifacts = files.map((_, index) => ({
		id: 100 + index,
		name: `numbers-${index}`,
		size_in_bytes: index ? 1 : 1e9
	}))
	const { log, lines } = await post({ files, artifacts })
	assert.match(lines[1], /incomplete: 1 of/)
	assert.match(log[0], /too large/)
})

/** Changes one thing in good numbers. */
const spoil = change => {
	const spoiled = numbers()
	change(spoiled, spoiled.runtimes.node)
	return JSON.stringify(spoiled)
}

const HOSTILE = [
	'socket: @everyone',
	'socket: <img src=x>',
	'socket: [a](https://evil.example)',
	'socket: a | b',
	'socket: `a`',
	'socket: a\n## b',
	'socket: www.evil.example',
	`socket: ${'a'.repeat(200)}`,
	'constructor',
	'__proto__',
	''
]

test('hostile numbers are refused', () => {
	assert.doesNotThrow(() => readNumbers(spoil(() => {})))
	const rename = (object, name) => JSON.parse(`{${JSON.stringify(name)}:${JSON.stringify(Object.values(object)[0])}}`)
	const hostile = [
		'',
		'null',
		'[]',
		'5',
		'{}',
		...HOSTILE.flatMap(name => [
			spoil(all => (all.cases = [name])),
			spoil(all => (all.baseCases = [name])),
			spoil((_, node) => (node.names = [name])),
			spoil((_, node) => (node.metrics = [name])),
			spoil((_, node) => (node.samples = rename(node.samples, name))),
			spoil((_, node) => (node.sides.head.errors = rename({ a: 'x' }, name))),
			spoil((_, node) => (node.sides.head.results = rename(node.sides.head.results, name))),
			spoil((_, { sides }) => (sides.head.results.instructions = rename(sides.head.results.instructions, name))),
			spoil((_, { sides }) => (sides.head.results.memory = rename(sides.head.results.instructions, name))),
			spoil(all => (all.runtimes = rename(all.runtimes, name))),
			spoil(all => (all.commits = `${BASE}..${name}`))
		]),
		...[-1, 1e16, null, '5', [1], {}, true].map(value =>
			spoil((_, { sides }) => (sides.head.results.instructions[NAME] = [value]))
		),
		spoil((_, { sides }) => (sides.head.results.instructions[NAME] = Array(21).fill(1))),
		spoil((_, { sides }) => (sides.head.results.instructions[NAME] = { length: 5 })),
		spoil((_, { sides }) => (sides.head.results.size = { '@a/b/c': [1] })),
		spoil((_, node) => (node.samples.instructions = 1e9)),
		spoil((_, node) => delete node.sides.again),
		spoil((_, node) => (node.sides = null)),
		spoil(all => (all.commits = 5)),
		spoil(all => (all.cases = Array.from({ length: 201 }, (_, index) => `socket: ${index}`)))
	]
	for (const text of hostile) assert.throws(() => readNumbers(text), undefined, text)
})

test('fields that are not known are left out', () => {
	const read = readNumbers(
		spoil((all, node) => Object.assign(all, { text: 'x' }) && Object.assign(node, { text: 'x' }))
	)
	assert.deepEqual(Object.keys(read), ['commits', 'cases', 'baseCases', 'runtimes'])
	assert.deepEqual(Object.keys(read.runtimes.node), ['names', 'metrics', 'samples', 'sides'])
	assert.equal(read.runtimes.node.sides.head.results.constructor, undefined)
})

test('a log line of an artifact cannot be a command', async () => {
	const { log } = await post({ files: withPart(zip('\n::error::x')) })
	assert(log.every(line => !/\n/.test(line)))
})

test('no name can make a mention, a link or HTML, not even an allowed one', async () => {
	const { body } = await post({
		files: withPart(zip(spoil((_, { sides }) => (sides.head.results.size = { '@org/name': [5] }))))
	})
	assert.doesNotMatch(body.replace(/`[^`\n]*`/g, ''), /@|<(?!\/?(details|summary)>|!-- baileys)/)
})
