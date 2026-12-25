// memory.mjs <side> <format>: opens sessions from first messages and answers each one. Rows are thrown away, so what grows is the process itself.
// Prints a mark and waits for a line, so that memory.py can read the counters of this process.
import { createInterface } from 'node:readline'
const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]()
const heap = () => { const m = process.memoryUsage(); return Object.fromEntries(['heapUsed', 'heapTotal', 'external', 'arrayBuffers'].map(k => [k, +(m[k] / 1048576).toFixed(1)])) }
const mark = async (name, extra) => { console.log(JSON.stringify({ mark: name, heap: heap(), ...extra })); await lines.next() }
const collect = () => globalThis.Bun ? Bun.gc(true) : globalThis.gc?.()
const rest = ms => new Promise(r => setTimeout(r, ms))
const [side, sessionFormat] = [process.env.SIDE ?? process.argv[2], process.argv[3]]
await mark('empty')
const { TEXT, addressOf, open, receiver } = await import('./lib.mjs')
const { ls, core, proof } = await open(side), o = { sessionFormat }
await mark('loaded', { proof })
const bob = receiver(ls)
let done = 0
const until = async n => { for (; done < n; done++) {
	const from = addressOf(done + 1), text = await ls.decrypt(bob.store, from, bob.take(done), o)
	if (text.length !== TEXT.length) throw new Error('wrong text')
	await ls.encrypt(bob.store, from, TEXT, o)
	bob.rows.clear(); bob.ids.clear()
} }
for (const n of (process.env.MARKS ?? '100,1000,5000,20000').split(',').map(Number)) {
	await until(n); await mark(`${n}`)
	collect(); await rest(1500); collect(); await mark(`${n} at rest`)
}
await mark('idle')
process.exit(0)
