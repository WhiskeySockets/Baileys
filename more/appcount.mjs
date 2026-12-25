// appcount.mjs <side>: app state per record, between marks like count.mjs
import { createInterface } from 'node:readline'
import { open, root } from './lib.mjs'
import { loadLibrary } from './ci-cases/library.mjs'
import { appStateCase, cpuCases } from './ci-cases/cases.mjs'
const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator](), side = process.argv[2], { proof } = await open(side)
console.log(JSON.stringify(proof)); await lines.next()
const { baileys } = await loadLibrary(`${root(side)}/baileys`), read = await appStateCase(baileys, 500), write = (await cpuCases(baileys)).find(c => c.name === 'app-state: encrypt 100 changes')
for (const [name, run, each] of [['app state: read, per record', read.run, 500], ['app state: write, per record', write.run, 100]]) {
	for (let k = 0; k < 16; k++) { await run(); if (k % 8 === 7) await new Promise(r => setTimeout(r, 300)) }
	for (let k = 0; k < 5; k++) { console.log(`${each} ${name}`); await lines.next(); await run(); console.log('end'); await lines.next() }
}
process.exit(0)
