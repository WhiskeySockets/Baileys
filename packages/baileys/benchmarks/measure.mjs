// Measures one built checkout in a process of its own and prints the numbers as JSON:
//   node <flags> benchmarks/measure.mjs count|time|memory <packages/baileys of the checkout>
// compare.mjs runs this for the base and for the pull request, with the flags that each mode needs.
import { getPriority } from 'node:os'
import v8 from 'node:v8'
import { cases } from './cases.mjs'
import { connect, startServer } from './client.mjs'
import { loadLibrary, OWN_PACKAGE } from './library.mjs'
import { store } from './people.mjs'

const [, , mode, packageDir = OWN_PACKAGE] = process.argv

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const readHeap = () => {
	const { used_heap_size: usedHeapSize, external_memory: externalMemory } = v8.getHeapStatistics()
	return { usedHeapSize, externalMemory }
}

const bytesBetween = (before, after) =>
	after.usedHeapSize - before.usedHeapSize + Math.max(0, after.externalMemory - before.externalMemory)

let sections = 0

/** Every byte that `work` allocates, also what was freed again, and its calls to the key store. */
const count = async work => {
	const profiler = new v8.GCProfiler()
	profiler.start()
	const calls = store.calls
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
	const result = { section, allocated: 0, storeCalls: store.calls - calls }
	for (const { beforeGC, afterGC } of profiler.stop().statistics) {
		result.allocated += bytesBetween(last, beforeGC.heapStatistics)
		last = afterGC.heapStatistics
	}

	result.allocated += bytesBetween(last, end)
	return result
}

/** How long the event loop was kept busy without a break while `work` ran, in milliseconds. */
const longestBlock = async work => {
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
	return { block }
}

const measureCases = async (baileys, server, measure, rounds) => {
	const results = {}
	for (const [name, make] of Object.entries(cases)) {
		try {
			const { prepare, run, check, close } = await make(baileys, server)
			results[name] = []
			for (let round = 0; round < rounds; round++) {
				const input = await prepare?.(round)
				globalThis.gc()
				results[name].push(await measure(() => run(input)))
				await check?.(input)
			}

			await close?.()
		} catch (error) {
			// the other cases still count
			console.error(name, error)
			results[name] = { error: String(error?.message ?? error).split('\n')[0] }
		}
	}

	return results
}

const usedBytes = async () => {
	for (let i = 0; i < 4; i++) {
		globalThis.gc()
		await sleep(50)
	}

	const { heapUsed, external } = process.memoryUsage()
	return heapUsed + external
}

const memoryPerConnection = async (baileys, server) => {
	const connections = []
	const open = async count => {
		for (let i = 0; i < count; i++) connections.push(await connect(baileys, server))
		await sleep(500)
	}

	// the first connections also load code that all of them share
	await open(5)
	const before = await usedBytes()
	await open(40)
	return ((await usedBytes()) - before) / 40
}

const modes = {
	count: (...library) => measureCases(...library, count, 4),
	time: (...library) => measureCases(...library, longestBlock, 6),
	memory: memoryPerConnection
}

const baileys = await loadLibrary(packageDir)
const server = await startServer()
const results = await modes[mode](baileys, server)
server.stop()
process.stdout.write(JSON.stringify(results), () => process.exit(0))
