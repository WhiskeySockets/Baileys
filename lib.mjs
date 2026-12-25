// Opens the build of one checkout and proves which WASM file it runs.
import crypto from 'node:crypto'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { fileURLToPath } from 'node:url'
const read = fs.readFileSync, opened = []
fs.readFileSync = (path, ...rest) => { const data = read(path, ...rest); if (String(path).endsWith('.wasm')) opened.push([String(path), crypto.createHash('sha256').update(data).digest('hex').slice(0, 16)]); return data }
syncBuiltinESMExports()
export const isBun = !!process.versions.bun
export const root = side => side.startsWith('/') ? `${side}/packages` : fileURLToPath(new URL(`./sides/${side}/packages`, import.meta.url))
export const open = async side => {
	const P = root(side), t = performance.now()
	const core = await import(`${P}/core/dist/index.js`)
	const loadMs = performance.now() - t
	const ls = await import(`${P}/libsignal/dist/esm/index.js`)
	const variant = core.__wasmSimdActive ? 'simd' : 'nosimd'
	const onDisk = crypto.createHash('sha256').update(read(`${P}/core/dist/wasm/${variant}.wasm`)).digest('hex').slice(0, 16)
	// `operations` exists only in the new core, which also proves the build where the hook is not seen
	return { core, ls, loadMs, proof: { variant, onDisk, opened, isNew: 'operations' in core.AppStateBatch.prototype } }
}
const SIZE = 640
const fd = () => fs.openSync(process.env.MESSAGES_FILE ?? new URL('./messages.bin', import.meta.url), 'r')
/** A receiver and 40,000 first messages, each from another sender and for another pre-key. Written once, the same for every build. */
export const makeFixture = async (ls, count) => {
	const id = ls.generateIdentityKeyPair(), spk = ls.generateSignedPreKey(id, 1), out = Buffer.alloc((count + 1) * SIZE)
	Buffer.from(JSON.stringify([id.public, id.private, spk.keyPair.public, spk.keyPair.private, spk.signature].map(k => Buffer.from(k).toString('hex')))).copy(out)
	for (let i = 0; i < count; i++) {
		const me = party(ls), pre = ls.generatePreKey(i + 1).keyPair, at = (i + 1) * SIZE
		await ls.processPreKeyBundle(me.store, addressOf(0), { registrationId: 7, identityKey: id.public, signedPreKey: { keyId: 1, publicKey: spk.keyPair.public, signature: spk.signature }, preKey: { keyId: i + 1, publicKey: pre.public } }, { sessionFormat: 'native' })
		const { type, ciphertext } = await ls.encrypt(me.store, addressOf(0), TEXT, { sessionFormat: 'native' })
		if (type !== 'pkmsg' || ciphertext.length > SIZE - 80) throw new Error(`${type} ${ciphertext.length}`)
		out.set(pre.public, at); out.set(pre.private, at + 33); out.writeUInt16LE(ciphertext.length, at + 65); out.set(ciphertext, at + 67)
	}
	fs.writeFileSync(new URL('./messages.bin', import.meta.url), out)
}
export const TEXT = Buffer.from('The quick brown fox jumps over the lazy dog, and then it does it once more.')
export const addressOf = index => ({ name: String(90000000000000 + index), deviceId: 0 })
export const party = (ls, id = ls.generateIdentityKeyPair(), spk = ls.generateSignedPreKey(id, 1)) => {
	const rows = new Map(), ids = new Map(), senderKeys = new Map(), pre = new Map(), local = { identityKeyPair: id, registrationId: 7 }
	return { id, spk, rows, ids, pre, senderKeys, store: {
		getLocalIdentity: () => local, loadSession: a => rows.get(a), loadIdentity: a => ids.get(a), loadPreKey: i => pre.get(i),
		loadSignedPreKey: () => spk, isTrustedIdentity: () => true, loadSenderKey: k => senderKeys.get(k),
		commit: w => {
			for (const a in w.sessions) rows.set(a, w.sessions[a])
			for (const a in w.identities) ids.set(a, w.identities[a])
			for (const i in w.preKeys) pre.delete(+i)
			for (const k in w.senderKeys) senderKeys.set(k, w.senderKeys[k])
		} } }
}
/** The receiver of the fixture. `take(i)` puts pre-key i in its store and returns the message. */
export const receiver = ls => {
	const f = fd(), at = i => { const b = Buffer.allocUnsafeSlow(SIZE); fs.readSync(f, b, 0, SIZE, i * SIZE); return b }
	const head = at(0), k = JSON.parse(head.toString('latin1').slice(0, head.indexOf(']') + 1)).map(h => new Uint8Array(Buffer.from(h, 'hex')))
	const bob = party(ls, { public: k[0], private: k[1] }, { keyPair: { public: k[2], private: k[3] }, signature: k[4] })
	bob.take = i => { const b = at(i + 1); bob.pre.set(i + 1, { public: new Uint8Array(b.subarray(0, 33)), private: new Uint8Array(b.subarray(33, 65)) }); return { type: 'pkmsg', ciphertext: new Uint8Array(b.subarray(67, 67 + b.readUInt16LE(65))) } }
	return bob
}
