// Measures one built checkout in a process of its own and prints the numbers as JSON:
//   node|bun <flags> benchmarks/measure.mjs count|calls|time|memory|heap <packages/baileys of the checkout> [rounds]
// compare.mjs runs this for each side, with the flags that each mode needs.
import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { getPriority } from 'node:os'
import { pathToFileURL } from 'node:url'
import v8 from 'node:v8'
import { cases } from './cases.mjs'
import { befriend, receive, signIn, startServer } from './client.mjs'
import { loadLibrary, WARM_UP } from './library.mjs'
import { inOrder, store, times } from './people.mjs'
import { checkpoint, countStatements, holdCheckpoints, sql, written } from './sqlite.mjs'

const [, , mode, packageDir, rounds] = process.argv
/** The cases to measure, if not all. */
const names = process.env.BENCH_CASES ? JSON.parse(process.env.BENCH_CASES) : Object.keys(cases)

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const collectGarbage = () => (globalThis.Bun ? globalThis.Bun.gc(true) : globalThis.gc())

/**
 * Node cuts small buffers out of one block of `Buffer.poolSize` bytes. How full it is depends on all the work before, and
 * so does whether a case needs one block more. This gives every case a new block, filled to the same place.
 */
export const renewBufferPool = () => {
	const take = () => Buffer.allocUnsafe((Buffer.poolSize >>> 1) - 8).buffer
	const block = take()
	while (take() === block);
}

const readHeap = () => {
	const { used_heap_size: usedHeapSize, external_memory: externalMemory } = v8.getHeapStatistics()
	return { usedHeapSize, externalMemory }
}

const bytesBetween = (before, after) =>
	after.usedHeapSize - before.usedHeapSize + Math.max(0, after.externalMemory - before.externalMemory)

let sections = 0

/** Every byte that `work` allocates, also what was freed again. */
const count = async work => {
	const profiler = new v8.GCProfiler()
	profiler.start()
	let last = readHeap()
	// compare.mjs lets valgrind write down its count at each of these two calls. They do nothing else.
	const section = ++sections
	getPriority()
	try {
		await work()
	} finally {
		getPriority()
	}

	const end = readHeap()
	const result = { section, allocated: 0 }
	for (const { beforeGC, afterGC } of profiler.stop().statistics) {
		result.allocated += bytesBetween(last, beforeGC.heapStatistics)
		last = afterGC.heapStatistics
	}

	result.allocated += bytesBetween(last, end)
	return result
}

const readCalls = file => ({
	storeCalls: store.calls,
	sqlReads: sql.reads,
	sqlWrites: sql.writes,
	sqlOther: sql.other,
	...(file ? written(file) : { commits: 0, pages: 0 })
})

/** The calls to the key store, and what SQLite had to do. */
const countCalls = async (work, file) => {
	const before = readCalls(file)
	await work()
	// some changes are saved right after the work
	await sleep(50)
	const after = readCalls(file)
	return Object.fromEntries(Object.entries(after).map(([name, value]) => [name, value - before[name]]))
}

/** How long the event loop was kept busy without a break. Looking for that takes the whole processor. */
const watchLoop = async work => {
	let running = true
	let block = 0
	let last = performance.now()
	const turn = () => {
		const now = performance.now()
		block = Math.max(block, now - last)
		last = now
		if (running) setImmediate(turn)
	}

	setImmediate(turn)
	await work()
	// the turn that ended the work counts too
	await new Promise(resolve => setImmediate(resolve))
	running = false
	return block
}

/** How long `work` and the processor take. */
const clock = async work => {
	const before = process.cpuUsage()
	const start = performance.now()
	await work()
	const duration = performance.now() - start
	const { user, system } = process.cpuUsage(before)
	return { duration, cpu: (user + system) / 1000 }
}

/**
 * After the warm-up every second round tells the longest block. The others tell how long the work and the processor take,
 * and what a checkpoint of the pages that the work wrote takes. Each round starts with an empty log.
 */
const time = async (work, file, round) => {
	if (file) checkpoint(file)
	if (round >= WARM_UP && round % 2) return { block: await watchLoop(work), duration: 0, cpu: 0, checkpoint: 0 }
	const result = { block: 0, ...(await clock(work)), checkpoint: 0 }
	if (file && round >= WARM_UP) {
		// some changes are saved right after the work
		await sleep(10)
		let isNew
		const { cpu } = await clock(() => {
			isNew = checkpoint(file)
		})
		if (isNew) result.checkpoint = cpu
	}

	return result
}

/** Under valgrind a case takes up to about a minute. This is for a wait that has no limit of its own. */
const CASE_LIMIT = 300_000

class CaseTimeout extends Error {}
const withLimit = async (work, timeout) => {
	let timer
	const limit = new Promise((_, reject) => {
		timer = setTimeout(() => reject(new CaseTimeout(`still not done after ${timeout / 1000} s`)), timeout)
	})
	try {
		return await Promise.race([work, limit])
	} finally {
		clearTimeout(timer)
	}
}

const measureCase = async (baileys, server, name, measure) => {
	const found = []
	const { file, prepare, run, check, close } = await cases[name](baileys, server)
	for (let round = 0; round < Number(rounds); round++) {
		const input = await prepare?.(round)
		renewBufferPool()
		collectGarbage()
		found.push(await measure(() => run(input), file, round))
		await check?.(input)
	}

	await close?.()
	return found
}

const measureCases = (baileys, server, measure) => runCases(names, name => measureCase(baileys, server, name, measure))

export const runCases = async (names, run, timeout = CASE_LIMIT) => {
	const results = {}
	for (const name of names) {
		// compare.mjs shows the last line if this process never ends
		console.error(name)
		try {
			results[name] = await withLimit(run(name), timeout)
		} catch (error) {
			console.error(name, error)
			results[name] = { error: String(error?.message ?? error).split('\n')[0] }
			// The work cannot be cancelled. Flush the completed results and exit this process before any more cases.
			if (error instanceof CaseTimeout) break
		}
	}

	return results
}

const CONNECTIONS = 200
const MESSAGES = 20

/** Signs in many accounts, each with 3 people who write to it, and calls `read` while idle and after the messages. */
const withConnections = async (baileys, server, read) => {
	const clients = await inOrder(times(CONNECTIONS), async () => {
		const client = await signIn(baileys, server)
		await befriend(client, server, 3)
		await server.call('prepare', { account: client.index, to: client.lid, count: MESSAGES, first: 0, senders: 3 })
		return client
	})
	const before = await read('idle')
	const texts = Promise.all(clients.map(({ sock }) => receive(sock, MESSAGES)))
	for (const { index } of clients) server.call('burst', { account: index })
	const received = (await texts).flat().length
	if (received !== CONNECTIONS * MESSAGES) throw new Error(`got ${received} messages`)
	return { ...before, ...(await read('after')) }
}

const LINUX = process.platform === 'linux'
/** Linux can forget the peak so far. Elsewhere it is the peak since the process started. */
export const resetPeak = (write = writeFileSync) => {
	try {
		write('/proc/self/clear_refs', '5')
		return true
	} catch {
		return false
	}
}

const readPeak = reset =>
	reset
		? Number(/VmHWM:\s+(\d+) kB/.exec(readFileSync('/proc/self/status', 'latin1'))[1]) * 1024
		: process.resourceUsage().maxRSS * 1024

/** What the operating system gives to the process. Nothing here collects garbage: that is up to the runtime. */
const processMemory = (...library) => {
	let reset = false
	return withConnections(...library, async phase => {
		const peak = phase === 'after' && readPeak(reset)
		await sleep(3000)
		const used = process.memoryUsage.rss()
		if (phase === 'idle') {
			reset = LINUX && resetPeak()
			return { idle: used }
		}

		return { [reset ? 'peak' : 'lifetimePeak']: peak, after: used }
	})
}

/** What is still in use after a collection, per connection. */
const heapMemory = async (baileys, server) => {
	const empty = await usedBytes()
	return withConnections(baileys, server, async phase => ({ [phase]: ((await usedBytes()) - empty) / CONNECTIONS }))
}

const usedBytes = async () => {
	for (let i = 0; i < 4; i++) {
		collectGarbage()
		await sleep(100)
	}

	const { heapUsed, external } = process.memoryUsage()
	return heapUsed + external
}

const modes = {
	count: (...library) => measureCases(...library, count),
	calls: (...library) => measureCases(...library, countCalls),
	time: (...library) => measureCases(...library, time),
	memory: processMemory,
	heap: heapMemory
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
	// moves everything that comes later in memory, see compare.mjs
	globalThis.ballast = Array.from({ length: Number(process.env.BENCH_SEED ?? 0) * 1237 }, () => ({}))
	const baileys = await loadLibrary(packageDir)
	if (mode === 'calls') countStatements(baileys)
	if (mode === 'time') holdCheckpoints(baileys)
	const server = await startServer()
	const results = await modes[mode](baileys, server)
	server.stop()
	process.stdout.write(JSON.stringify(results), () => process.exit(0))
}
