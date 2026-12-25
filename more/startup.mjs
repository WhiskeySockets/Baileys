// startup.mjs <side> <format>: milliseconds to load the core and libsignal, and for the first use of each kind
const t0 = performance.now(), { TEXT, addressOf, open, receiver } = await import('./lib.mjs'), t1 = performance.now()
const { ls, loadMs, proof } = await open(process.env.SIDE ?? process.argv[2]), o = { sessionFormat: process.argv[3] }, bob = receiver(ls), message = bob.take(0), from = addressOf(1)
const a = performance.now(); await ls.decrypt(bob.store, from, message, o); const b = performance.now(); await ls.encrypt(bob.store, from, TEXT, o); const c = performance.now()
for (let i = 1; i < 20; i++) await ls.decrypt(bob.store, addressOf(i + 1), bob.take(i), o)
const d = performance.now()
console.log(JSON.stringify({ proof, out: { 'load core (ms)': loadMs, 'first new session (ms)': b - a, 'first answer (ms)': c - b, 'load, first session and answer (ms)': loadMs + c - a, 'next 19 new sessions (ms)': d - c } })); process.exit(0)
