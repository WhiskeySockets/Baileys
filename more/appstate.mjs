// appstate.mjs <side>: microseconds per record, through the baileys functions of that checkout
import { open, root } from './lib.mjs'
import { loadLibrary } from './ci-cases/library.mjs'
import { appStateCase, cpuCases } from './ci-cases/cases.mjs'
const side = process.env.SIDE ?? process.argv[2], { proof } = await open(side), { baileys } = await loadLibrary(`${root(side)}/baileys`), out = {}
const timed = async (name, run, each, warm, batches) => {
	for (let i = 0; i < warm; i++) await run(); await new Promise(r => setTimeout(r, 200))
	const v = []; for (let i = 0; i < batches; i++) { const t = performance.now(); await run(); v.push((performance.now() - t) * 1000 / each) }
	out[name] = v.sort((a, b) => a - b)[batches >> 1]
}
const page = await appStateCase(baileys, 1000); await timed('app state: read, per record', page.run, 1000, 15, 21)
const write = (await cpuCases(baileys)).find(c => c.name === 'app-state: encrypt 100 changes'); await timed('app state: write, per record', write.run, 100, 8, 15)
console.log(JSON.stringify({ proof, out })); process.exit(0)
