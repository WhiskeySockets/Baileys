import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { extractABProps, extractBinary, extractMedia, extractMex, extractWam } from '../scripts/wa-web/extractors.mjs'
import { evaluateModule, findModules, ModuleRef, UNKNOWN } from '../scripts/wa-web/static-eval.mjs'

// Small modules in the shape WhatsApp Web ships them.
const FIXTURES = {
	WAWapDict: `__d("WAWapDict", [], (function(t, n, r, o, a, i) {
	"use strict";
	var e = 3, l = ["xmlstreamstart", "xmlstreamend"], s = ["a", "b"], u = ["c"], c = ["d"], d = ["e"], m = [s, u, c, d];
	i.DICT_VERSION = e, i.SINGLE_BYTE_TOKEN = l, i.DICTIONARY_0_TOKEN = s, i.DICTIONARIES = m;
}), 66);`,
	WAWebABPropsConfigs: `__d("WAWebABPropsConfigs", [], (function(t, n, r, o, a, i) {
	"use strict";
	var e = { zeta: [2, "int", 33, 33], alpha: [1, "bool", !1, !0], gamma: [3, "string", "x", ""], delta: [4, "float", -1.5, 2] };
	i.ABPropConfigs = e;
}), 66);`,
	WAWebWamEnumAecMode: `__d("WAWebWamEnumAecMode", [], (function(t, n, r, o, a, i) {
	var e = Object.freeze({ NONE: 1, SOFTWARE: 2 });
	i.AEC_MODE = e;
}), 66);`,
	WAWebWamCodegenUtils: `__d("WAWebWamCodegenUtils", [], (function(t, n, r, o, a, i, l) {
	var u = Object.freeze({ INTEGER: "integer" });
	l.TYPES = u;
}), 98);`,
	WAWebFooWamEvent: `__d("WAWebFooWamEvent", ["WAWebWamCodegenUtils", "WAWebWamEnumAecMode"], (function(t, n, r, o, a, i, l) {
	var e, s = (e = o("WAWebWamCodegenUtils")).defineEvents({ Foo: [
		6816,
		{ count: [1, e.TYPES.INTEGER], mode: [2, o("WAWebWamEnumAecMode").AEC_MODE] },
		[1, 1, 20],
		"private"
	] }, { Foo: [[[], [], [[function(e) { return e.getValue("count") >= 0; }, "count >= 0"]]]] });
	l.FooWamEvent = s;
}), 98);`,
	WAWebWamGlobals: `__d("WAWebWamGlobals", ["WAWebWamCodegenUtils", "WAWebWamEnumAecMode"], (function(t, n, r, o, a, i, l) {
	var e, s = (e = o("WAWebWamCodegenUtils")).defineGlobal({
		appVersion: [17, e.TYPES.INTEGER, ["regular", "private"]],
		aec: [3, o("WAWebWamEnumAecMode").AEC_MODE, ["regular"]]
	});
	l.WamGlobals = s;
}), 98);`,
	'WAWebMexFooQuery.graphql': `__d("WAWebMexFooQuery.graphql", [], (function(t, n, r, o, a, i) {
	"use strict";
	var e = (function() {
		var e = [{ defaultValue: null, kind: "LocalArgument", name: "input" }], t = { alias: null, kind: "ScalarField", name: "id" }, n = [{
			alias: null, args: null, kind: "LinkedField", name: "xwa2_foo", plural: !1, selections: [t]
		}];
		return {
			fragment: { argumentDefinitions: e, kind: "Fragment", selections: n, type: "Query" },
			kind: "Request",
			operation: { argumentDefinitions: e, kind: "Operation", name: "WAWebMexFooQuery", selections: n },
			params: { id: "1234", metadata: {}, name: "WAWebMexFooQuery", operationKind: "query", text: null }
		};
	})();
	a.exports = e;
}), null);`,
	'WAWebMexBarMutation.graphql': `__d("WAWebMexBarMutation.graphql", [], (function(t, n, r, o, a, i) {
	var e = (function() {
		var e = [{ alias: null, args: null, kind: "ScalarField", name: "xwa2_bar", storageKey: null }];
		return {
			operation: { kind: "Operation", name: "WAWebMexBarMutation", selections: e },
			params: { id: n("WAWebMexBarMutation_facebookRelayOperation"), metadata: {}, name: "WAWebMexBarMutation", operationKind: "mutation", text: null }
		};
	})();
	a.exports = e;
}), null);`,
	WAWebMexBarMutation_facebookRelayOperation: `__d("WAWebMexBarMutation_facebookRelayOperation", [], (function(t, n, r, o, a, i) {
	a.exports = "5678";
}), null);`,
	'WAWebFooFragment.graphql': `__d("WAWebFooFragment.graphql", [], (function(t, n, r, o, a, i) {
	var e = { kind: "Fragment", name: "WAWebFooFragment", selections: [] };
	a.exports = e;
}), null);`,
	WAMediaHkdfInfo: `__d("WAMediaHkdfInfo", ["err"], (function(t, n, r, o, a, i, l) {
	"use strict";
	function e(e) {
		switch (e) {
			case "document": return "WhatsApp Document Keys";
			case "image":
			case "sticker": return "WhatsApp Image Keys";
			default: throw r("err")("unexpected media type " + e);
		}
	}
	l.getMediaHkdfInfo = e;
}), 98);`
}

const fixtureSource = () => {
	const modules = new Map()
	for (const text of Object.values(FIXTURES)) for (const [name, mod] of findModules(text)) modules.set(name, mod)
	return { revision: 1, source: 'test', complete: true, names: [...modules.keys()], get: n => modules.get(n) }
}

describe('static evaluation', () => {
	it('never runs module code', () => {
		const [mod] = findModules(`__d("X", [], (function(t, n, r, o, a, i) {
			globalThis.__protococktailRan = 1;
			var e = (function() { globalThis.__protococktailRan = 2; return 1; })();
			i.value = e, i.other = String(e);
		}), 1);`).values()
		const { exports } = evaluateModule(mod)
		assert.equal(globalThis.__protococktailRan, undefined)
		assert.equal(exports.value, 1)
		assert.equal(exports.other, UNKNOWN)
	})

	it('resolves locals, booleans, negatives, module references and shadowed require names', () => {
		const [mod] = findModules(`__d("X", ["Y"], (function(t, n, r, o, a, i, l) {
			var e = { yes: !0, no: !1, neg: -2, ref: o("Y").Z };
			var s = (function() { var o = { local: 1 }; return o.local; })();
			l.e = e, l.s = s;
		}), 1);`).values()
		const { exports } = evaluateModule(mod)
		assert.deepEqual({ ...exports.e, ref: String(exports.e.ref) }, { yes: true, no: false, neg: -2, ref: 'Y.Z' })
		assert.ok(exports.e.ref instanceof ModuleRef)
		assert.equal(exports.s, 1)
	})
})

describe('extractors', () => {
	const source = fixtureSource()

	it('binary', () => {
		assert.deepEqual(extractBinary(source), {
			dictVersion: 3,
			singleByteTokens: ['xmlstreamstart', 'xmlstreamend'],
			doubleByteTokens: [['a', 'b'], ['c'], ['d'], ['e']]
		})
	})

	it('abprops, sorted by name', () => {
		const { props } = extractABProps(source)
		assert.deepEqual(Object.keys(props), ['alpha', 'delta', 'gamma', 'zeta'])
		assert.deepEqual(props.alpha, { code: 1, type: 'bool', default: false, internalDefault: true })
		assert.deepEqual(props.delta, { code: 4, type: 'float', default: -1.5, internalDefault: 2 })
	})

	it('wam events, globals and enums', () => {
		const wam = extractWam(source)
		assert.deepEqual(wam.enums, { AecMode: { NONE: 1, SOFTWARE: 2 } })
		assert.deepEqual(wam.events.Foo, {
			id: 6816,
			weights: [1, 1, 20],
			channel: 'private',
			props: { count: { id: 1, type: 'integer' }, mode: { id: 2, type: { enum: 'AecMode' } } }
		})
		assert.deepEqual(wam.globals, {
			aec: { id: 3, type: { enum: 'AecMode' }, channels: ['regular'] },
			appVersion: { id: 17, type: 'integer', channels: ['regular', 'private'] }
		})
	})

	it('mex operations, with ids inline or in their own module, and no fragments', () => {
		assert.deepEqual(extractMex(source), {
			operations: {
				WAWebMexBarMutation: { id: '5678', kind: 'mutation', roots: ['xwa2_bar'], variables: [] },
				WAWebMexFooQuery: { id: '1234', kind: 'query', roots: ['xwa2_foo'], variables: ['input'] }
			}
		})
	})

	it('media hkdf info, including fall-through cases', () => {
		assert.deepEqual(extractMedia(source), {
			hkdfInfo: { document: 'WhatsApp Document Keys', image: 'WhatsApp Image Keys', sticker: 'WhatsApp Image Keys' }
		})
	})

	it('returns undefined when the source lacks the modules', () => {
		const empty = { revision: 1, source: 'test', complete: true, names: [], get: () => undefined }
		for (const extract of [extractBinary, extractABProps, extractWam, extractMex, extractMedia]) {
			assert.equal(extract(empty), undefined)
		}
	})
})

describe('extract-data.mjs on a cellar bundle', () => {
	const dir = mkdtempSync(join(tmpdir(), 'protococktail-data-'))
	after(() => rmSync(dir, { recursive: true, force: true }))

	it('writes every data set, its module and sources.json', async () => {
		const bundle = join(dir, 'bundle')
		mkdirSync(join(bundle, 'modules'), { recursive: true })
		writeFileSync(join(bundle, 'manifest.json'), JSON.stringify({ bundle: 'whatsapp-42' }))
		for (const [name, text] of Object.entries(FIXTURES)) writeFileSync(join(bundle, 'modules', `${name}.js`), text)
		const out = join(dir, 'out')
		const script = fileURLToPath(new URL('../scripts/extract-data.mjs', import.meta.url))
		const stdout = execFileSync(process.execPath, [script, '--cellar', bundle, '--out-dir', out], {
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'pipe']
		})
		assert.match(stdout, /^revision=42$/m)
		assert.match(stdout, /^changed=binary,abprops,wam,mex,media$/m)

		const sources = JSON.parse(readFileSync(join(out, 'sources.json'), 'utf8'))
		assert.deepEqual(sources.mex, { revision: 42, source: 'cellar:whatsapp-42', fullRevision: 42 })

		const mex = await import(join(out, 'mex.js'))
		assert.equal(mex.operations.WAWebMexFooQuery.id, '1234')
		assert.deepEqual(mex.default, JSON.parse(readFileSync(join(out, 'mex.json'), 'utf8')))
	})

	it('a partial source merges events and operations but replaces single-module sets', () => {
		const bundle = join(dir, 'bundle')
		const out = join(dir, 'out')
		writeFileSync(join(bundle, 'manifest.json'), JSON.stringify({ bundle: 'whatsapp-43' }))
		rmSync(join(bundle, 'modules', 'WAWebFooWamEvent.js'))
		rmSync(join(bundle, 'modules', 'WAWebMexFooQuery.graphql.js'))
		writeFileSync(
			join(bundle, 'modules', 'WAWebABPropsConfigs.js'),
			FIXTURES.WAWebABPropsConfigs.replace('alpha: [1, "bool", !1, !0], ', '')
		)
		const script = fileURLToPath(new URL('../scripts/extract-data.mjs', import.meta.url))
		execFileSync(process.execPath, [script, '--cellar', bundle, '--out-dir', out, '--partial'], { stdio: 'pipe' })

		const read = name => JSON.parse(readFileSync(join(out, `${name}.json`), 'utf8'))
		// Missing from a partial source does not mean removed.
		assert.ok(read('wam').events.Foo)
		assert.ok(read('mex').operations.WAWebMexFooQuery)
		// A single module is complete wherever it is found.
		assert.equal(read('abprops').props.alpha, undefined)
		const sources = read('sources')
		assert.deepEqual(sources.mex, { revision: 43, source: 'cellar:whatsapp-43', fullRevision: 42 })
		assert.deepEqual(sources.abprops, { revision: 43, source: 'cellar:whatsapp-43', fullRevision: 43 })
	})
})

describe('shipped data', () => {
	it('binary: version and dictionary sizes', async () => {
		const { dictVersion, singleByteTokens, doubleByteTokens } = await import('protococktail/binary')
		assert.equal(typeof dictVersion, 'number')
		assert.ok(singleByteTokens.length > 200 && singleByteTokens.length < 236)
		assert.equal(singleByteTokens[0], 'xmlstreamstart')
		assert.equal(doubleByteTokens.length, 4)
		for (const dict of doubleByteTokens) assert.ok(dict.length <= 256)
	})

	it('abprops: unique numeric codes and known types', async () => {
		const { props } = await import('protococktail/abprops')
		const codes = Object.values(props).map(p => p.code)
		assert.equal(new Set(codes).size, codes.length)
		for (const [name, p] of Object.entries(props)) {
			assert.ok(['bool', 'int', 'float', 'string'].includes(p.type), name)
			assert.ok(Number.isInteger(p.code), name)
		}
	})

	it('wam: every enum an event or global uses is present', async () => {
		const { events, globals, enums } = await import('protococktail/wam')
		const types = [
			...Object.values(events).flatMap(e => Object.values(e.props).map(p => p.type)),
			...Object.values(globals).map(g => g.type)
		]
		const missing = types.filter(t => typeof t === 'object' && !enums[t.enum]).map(t => t.enum)
		assert.deepEqual([...new Set(missing)], [])
	})

	it('mex: an id and at least one root each', async () => {
		const { operations } = await import('protococktail/mex')
		for (const [name, op] of Object.entries(operations)) {
			// Persisted ids are numeric; a few non-MEX GraphQL calls use the operation name as the id.
			assert.ok(/^\d+$/.test(op.id) || op.id === name, name)
			assert.ok(['query', 'mutation', 'subscription'].includes(op.kind), name)
			assert.ok(op.roots.length > 0, name)
		}
	})

	it('media: the HKDF info Baileys uses', async () => {
		const { hkdfInfo } = await import('protococktail/media')
		assert.equal(hkdfInfo.image, 'WhatsApp Image Keys')
		assert.equal(hkdfInfo['md-app-state'], 'WhatsApp App State Keys')
	})
})
