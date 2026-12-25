// count.mjs <side> <format>: a fixed number of operations between two marks. count.py reads the counters of this process there.
import { createInterface } from 'node:readline'
import { TEXT, addressOf, open, party, receiver } from './lib.mjs'
const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator](), rest = ms => new Promise(r => setTimeout(r, ms))
const [, , side, sessionFormat] = process.argv, o = { sessionFormat }, { ls, proof } = await open(side)
console.log(JSON.stringify(proof)); await lines.next()
const lap = async (name, n, work) => { console.log(`${n} ${name}`); await lines.next(); await work(); console.log('end'); await lines.next() }
const bob = receiver(ls); let i = 0
const take = n => { bob.rows.clear(); bob.ids.clear(); return Array.from({ length: n }, () => [addressOf(i + 1), bob.take(i++)]) }
const openAll = async l => { for (const [from, m] of l) await ls.decrypt(bob.store, from, m, o) }
for (let k = 0; k < 12; k++) { await openAll(take(100)); if (k % 4 === 3) await rest(400) }
for (let k = 0; k < 5; k++) { const l = take(100); await lap('new session: open first message', 100, () => openAll(l)) }
const peer = party(ls), pre = ls.generatePreKey(1).keyPair, me = party(ls)
const bundle = { registrationId: 7, identityKey: peer.id.public, signedPreKey: { keyId: 1, publicKey: peer.spk.keyPair.public, signature: peer.spk.signature }, preKey: { keyId: 1, publicKey: pre.public } }
const start = async () => { me.rows.clear(); for (let k = 0; k < 60; k++) { await ls.processPreKeyBundle(me.store, addressOf(k), bundle, o); await ls.encrypt(me.store, addressOf(k), TEXT, o) } }
for (let k = 0; k < 10; k++) { await start(); if (k % 4 === 3) await rest(300) }
for (let k = 0; k < 5; k++) await lap('new session: bundle and first message', 60, start)
const pairs = []
for (let k = 0; k < 60; k++) {
	const a = party(ls), b = party(ls), p = ls.generatePreKey(1).keyPair; b.pre.set(1, p); a.at = addressOf(1); b.at = addressOf(2)
	await ls.processPreKeyBundle(a.store, b.at, { registrationId: 7, identityKey: b.id.public, signedPreKey: { keyId: 1, publicKey: b.spk.keyPair.public, signature: b.spk.signature }, preKey: { keyId: 1, publicKey: p.public } }, o); pairs.push([a, b])
}
let sent
const seal = async () => { sent = []; for (const [a, b] of pairs) sent.push(await ls.encrypt(a.store, b.at, TEXT, o)) }
const unseal = async () => { let k = 0; for (const [a, b] of pairs) await ls.decrypt(b.store, a.at, sent[k++], o) }
const turn = () => pairs.forEach(p => p.reverse())
for (let k = 0; k < 24; k++) { await seal(); await unseal(); if (k % 2) turn(); if (k % 8 === 7) await rest(300) }
for (let k = 0; k < 5; k++) { turn(); await lap('1:1 encrypt', 60, seal); await lap('1:1 decrypt, new ratchet step', 60, unseal); await seal(); await lap('1:1 decrypt, same chain', 60, unseal) }
const G = '120363000000000001@g.us', a = party(ls), b = party(ls), at = addressOf(1); let msgs
await ls.processSenderKeyDistribution(b.store, G, at, await ls.createSenderKeyDistribution(a.store, G, at))
const enc = async () => { msgs = []; for (let k = 0; k < 60; k++) msgs.push((await ls.groupEncrypt(a.store, G, at, TEXT)).ciphertext) }, dec = async () => { for (const c of msgs) await ls.groupDecrypt(b.store, G, at, c) }
for (let k = 0; k < 16; k++) { await enc(); await dec(); if (k % 8 === 7) await rest(300) }
for (let k = 0; k < 5; k++) { await lap('group encrypt', 60, enc); await lap('group decrypt', 60, dec) }
process.exit(0)
