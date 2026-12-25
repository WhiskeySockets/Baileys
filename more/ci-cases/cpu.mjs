// CPU time of the cases in cases.mjs. CodSpeed runs this in CI; `pnpm --filter baileys bench` runs it on your machine.
import { setFlagsFromString } from 'node:v8'
import { withCodSpeed } from '@codspeed/tinybench-plugin'
import { Bench } from 'tinybench'
import { cpuCases } from './cases.mjs'
import { loadLibrary } from './library.mjs'

// By default V8 swaps in faster WASM code while the bridge runs, at a moment that differs between runs.
// One run could then cost twice as much as the next. With this flag the final code runs from the start.
setFlagsFromString('--no-liftoff')

const { baileys } = await loadLibrary()
const bench = withCodSpeed(new Bench({ time: 300, warmupTime: 100, throws: true }))

for (const { name, prepare, run } of await cpuCases(baileys)) {
	let input
	bench.add(name, () => run(input), {
		beforeEach: async () => {
			input = await prepare?.()
		}
	})
}

await bench.run()
if (!process.env.CODSPEED_ENV) {
	console.table(
		bench.tasks.map(({ name, result }) => ({
			case: name,
			'median (ms)': Number(result.latency.p50.toFixed(3)),
			'spread (±%)': Number(result.latency.rme.toFixed(1))
		}))
	)
}

// caches and timers of the library would keep the process alive
process.exit(0)
