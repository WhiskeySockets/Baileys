import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('../scripts/extract.mjs', import.meta.url))

const FIXTURES = {
	'Cert.pb': `__d("Cert.pb", ["$InternalEnum", "WAProtoConst"], (function(t, n, r, o, a, i, l) {
	var e, s = n("$InternalEnum")({ UNSPECIFIED: 0, FIRST: 1 }), u = {};
	u.name = "Cert", u.internalSpec = { profile: [1, (e = o("WAProtoConst")).TYPES.ENUM, s] };
	l.Cert$Profile = s, l.CertSpec = u;
}), 98);`,
	'Hello.pb': `__d("Hello.pb", ["Cert.pb", "WAProtoConst"], (function(t, n, r, o, a, i, l) {
	var e, s = {};
	s.name = "Hello", s.internalSpec = {
		key: [1, (e = o("WAProtoConst")).TYPES.BYTES],
		profile: [2, e.TYPES.ENUM, o("Cert.pb").Cert$Profile]
	};
	l.HelloSpec = s;
}), 98);`,
	'Lists.pb': `__d("Lists.pb", ["$InternalEnum", "WAProtoConst"], (function(t, n, r, o, a, i, l) {
	var e, s = n("$InternalEnum")({ NONE: 0, SOME: 1 }), u = {};
	u.name = "Lists", u.internalSpec = {
		plain: [1, (e = o("WAProtoConst")).FLAGS.REPEATED | e.TYPES.UINT32],
		packed: [2, e.FLAGS.REPEATED | e.FLAGS.PACKED | e.TYPES.UINT32],
		kinds: [3, e.FLAGS.REPEATED | e.TYPES.ENUM, s],
		names: [4, e.FLAGS.REPEATED | e.TYPES.STRING]
	};
	l.Lists$Kind = s, l.ListsSpec = u;
}), 98);`,
	'NewHello.pb': `__d("NewHello.pb", ["WAProtoConst"], (function(t, n, r, o, a, i, l) {
	var e, s = {};
	s.name = "Hello", s.internalSpec = { key: [1, (e = o("WAProtoConst")).TYPES.BYTES] };
	l.HelloSpec = s;
}), 98);`
}

describe('extract.mjs', () => {
	const dir = mkdtempSync(join(tmpdir(), 'protococktail-extract-'))
	after(() => rmSync(dir, { recursive: true, force: true }))

	const bundle = join(dir, 'bundle')
	mkdirSync(join(bundle, 'modules'), { recursive: true })
	writeFileSync(join(bundle, 'manifest.json'), JSON.stringify({ bundle: 'whatsapp-42' }))
	for (const [name, text] of Object.entries(FIXTURES)) writeFileSync(join(bundle, 'modules', `${name}.js`), text)

	const extract = modules => {
		const list = join(dir, 'modules.json')
		const out = join(dir, 'out.proto')
		writeFileSync(list, JSON.stringify({ modules }))
		execFileSync(process.execPath, [script, '--cellar', bundle, '--modules', list, '--out', out], {
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'pipe']
		})
		return readFileSync(out, 'utf8')
	}

	it('resolves an enum that a field names in another module', () => {
		assert.match(extract(['Cert.pb', 'Hello.pb']), /optional Cert\.Profile profile = 2;/)
	})

	it('writes out whether a repeated number is packed', () => {
		const proto = extract(['Lists.pb'])
		assert.match(proto, /repeated uint32 plain = 1 \[packed=false\];/)
		assert.match(proto, /repeated uint32 packed = 2 \[packed=true\];/)
		assert.match(proto, /repeated (Lists\.)?Kind kinds = 3 \[packed=false\];/)
		assert.match(proto, /repeated string names = 4;/)
	})

	it('fails with the module name when that module is not listed', () => {
		assert.throws(
			() => extract(['Hello.pb']),
			error => /Cert\$Profile \(Cert\.pb\) from member 'profile' of message Hello/.test(error.stderr)
		)
	})

	it('ignores such a reference in a definition that a later module replaces', () => {
		const schema = extract(['Hello.pb', 'NewHello.pb'])
		assert.match(schema, /optional bytes key = 1;/)
		assert.doesNotMatch(schema, /profile/)
		assert.throws(() => extract(['NewHello.pb', 'Hello.pb']))
	})
})
