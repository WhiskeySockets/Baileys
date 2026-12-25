// speed.mjs <side> <native|legacy> [prekey]: median microseconds per operation, wall and CPU of this thread's process
import { TEXT, addressOf, open, party, receiver } from './lib.mjs'
const side = process.env.SIDE ?? process.argv[2], sessionFormat = process.argv[3], only = process.argv[4]
const { ls, proof } = await open(side), o = { sessionFormat }, out = {}
const rest = ms => new Promise(r => setTimeout(r, ms))
const measure = async (batches, each, work, make) => {
	const wall = []; let cpu = 0
	for (let b = 0; b < batches; b++) {
		const input = await make?.(b), c = process.cpuUsage(), t = performance.now()
		await work(input, b); wall.push((performance.now() - t) * 1000 / each); const d = process.cpuUsage(c); cpu += d.user + d.system
	}
	wall.sort((a, b) => a - b)
	return { us: wall[batches >> 1], cpu: cpu / batches / each }
}
// First messages: warm-up until both compilers are done, then batches of 100 new senders
{
	const bob = receiver(ls); let i = 0
	const first = async n => { const m = Array.from({ length: n }, () => [addressOf(i + 1), bob.take(i++)]); return m }
	const run = async list => { for (const [from, message] of list) await ls.decrypt(bob.store, from, message, o) }
	for (let k = 0; k < 15; k++) { await run(await first(100)); if (k % 5 === 4) await rest(150); bob.rows.clear(); bob.ids.clear() }
	out['new session: open first message'] = await measure(only ? 25 : 12, 100, async l => { await run(l) }, async () => { bob.rows.clear(); bob.ids.clear(); return first(100) })
}
{
	const peer = party(ls), pre = ls.generatePreKey(1).keyPair
	const bundle = { registrationId: 7, identityKey: peer.id.public, signedPreKey: { keyId: 1, publicKey: peer.spk.keyPair.public, signature: peer.spk.signature }, preKey: { keyId: 1, publicKey: pre.public } }
	const me = party(ls); const run = async (_, b) => { for (let k = 0; k < 50; k++) { const to = addressOf(k); await ls.processPreKeyBundle(me.store, to, bundle, o); await ls.encrypt(me.store, to, TEXT, o) } me.rows.clear(); me.ids.clear() }
	for (let k = 0; k < 20; k++) await run(); await rest(150)
	out['new session: bundle and first message'] = await measure(only ? 25 : 12, 50, run)
}
if (!only) {
	// 40 conversations. A turn is 40 x 4 messages one way, opened by the other side, then the direction changes.
	const pairs = []
	for (let k = 0; k < 40; k++) {
		const a = party(ls), b = party(ls), pre = ls.generatePreKey(1).keyPair; b.pre.set(1, pre)
		a.at = addressOf(1); b.at = addressOf(2)
		await ls.processPreKeyBundle(a.store, b.at, { registrationId: 7, identityKey: b.id.public, signedPreKey: { keyId: 1, publicKey: b.spk.keyPair.public, signature: b.spk.signature }, preKey: { keyId: 1, publicKey: pre.public } }, o)
		pairs.push([a, b])
	}
	const sealed = async () => { const m = []; for (const [a, b] of pairs) m.push(await ls.encrypt(a.store, b.at, TEXT, o)); return m }
	const opened = async m => { let k = 0; for (const [a, b] of pairs) await ls.decrypt(b.store, a.at, m[k++], o) }
	const turn = () => pairs.forEach(p => p.reverse())
	for (let k = 0; k < 30; k++) { await opened(await sealed()); if (k % 2) turn(); if (k % 10 === 9) await rest(100) }
	const rows = [['encrypt', []], ['decrypt, new ratchet step', []], ['decrypt, same chain', []]].map(([n]) => [n, []])
	for (let k = 0; k < 25; k++) {
		turn(); let t = performance.now(); const one = await sealed(); rows[0][1].push(performance.now() - t)
		t = performance.now(); await opened(one); rows[1][1].push(performance.now() - t)
		const two = await sealed(); t = performance.now(); await opened(two); rows[2][1].push(performance.now() - t)
	}
	for (const [n, v] of rows) out[`1:1 ${n}`] = { us: v.sort((x, y) => x - y)[12] * 1000 / 40 }
	const G = '120363000000000001@g.us', a = party(ls), b = party(ls), me = addressOf(1)
	const skdm = await ls.createSenderKeyDistribution(a.store, G, me); await ls.processSenderKeyDistribution(b.store, G, me, skdm)
	const enc = async () => { const m = []; for (let k = 0; k < 50; k++) m.push((await ls.groupEncrypt(a.store, G, me, TEXT)).ciphertext); return m }
	const dec = async m => { for (const c of m) await ls.groupDecrypt(b.store, G, me, c) }
	for (let k = 0; k < 25; k++) { await dec(await enc()); if (k % 10 === 9) await rest(100) }
	const e = [], d = []
	for (let k = 0; k < 25; k++) { let t = performance.now(); const m = await enc(); e.push(performance.now() - t); t = performance.now(); await dec(m); d.push(performance.now() - t) }
	for (const [n, v] of [['encrypt', e], ['decrypt', d]]) out[`group ${n}`] = { us: v.sort((x, y) => x - y)[12] * 1000 / 50 }
}
console.log(JSON.stringify({ proof, out: Object.fromEntries(Object.entries(out).flatMap(([k, v]) => [[k, v.us], ...(v.cpu ? [[`${k} (CPU)`, v.cpu]] : [])])) }))
process.exit(0)
