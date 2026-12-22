// One extractor per data set. Each takes a source (see source.mjs) and returns plain JSON data, or
// undefined when the source does not have the modules it needs.

import { simple } from 'acorn-walk'
import { CallResult, collectCalls, evaluateModule, FUNCTION, isKnown, ModuleRef, UNKNOWN } from './static-eval.mjs'

const sortObject = object =>
	Object.fromEntries(Object.entries(object).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))

const requireKnown = (value, what) => {
	if (!isKnown(value)) throw new Error(`${what}: the module has a shape this extractor does not understand`)
	return value
}

/** WABinary token dictionaries (WAWapDict). */
export const extractBinary = source => {
	const mod = source.get('WAWapDict')
	if (!mod) return undefined
	const { exports } = evaluateModule(mod)
	const dictVersion = requireKnown(exports.DICT_VERSION, 'WAWapDict.DICT_VERSION')
	const singleByteTokens = requireKnown(exports.SINGLE_BYTE_TOKEN, 'WAWapDict.SINGLE_BYTE_TOKEN')
	const doubleByteTokens = requireKnown(exports.DICTIONARIES, 'WAWapDict.DICTIONARIES')
	if (typeof dictVersion !== 'number' || !Array.isArray(singleByteTokens) || !Array.isArray(doubleByteTokens)) {
		throw new Error('WAWapDict: unexpected export types')
	}

	return { dictVersion, singleByteTokens, doubleByteTokens }
}

/** AB prop definitions (WAWebABPropsConfigs): name -> [code, type, default, internal default]. */
export const extractABProps = source => {
	const mod = source.get('WAWebABPropsConfigs')
	if (!mod) return undefined
	const configs = requireKnown(evaluateModule(mod).exports.ABPropConfigs, 'WAWebABPropsConfigs.ABPropConfigs')
	const props = {}
	for (const [name, entry] of Object.entries(configs)) {
		const [code, type, defaultValue, internalDefault] = entry
		if (typeof code !== 'number' || typeof type !== 'string') throw new Error(`AB prop ${name}: unexpected entry`)
		props[name] = { code, type, default: defaultValue, internalDefault }
	}

	return { props: sortObject(props) }
}

const WAM_ENUM_PREFIX = 'WAWebWamEnum'
const WAM_TYPES = 'WAWebWamCodegenUtils.TYPES.'

/** `e.TYPES.INTEGER` -> 'integer'; `o("WAWebWamEnumFoo").FOO` -> { enum: 'Foo' }. */
const wamType = (value, what) => {
	if (value instanceof ModuleRef) {
		const ref = value.toString()
		if (ref.startsWith(WAM_TYPES)) return value.path[1].toLowerCase()
		if (value.module.startsWith(WAM_ENUM_PREFIX) && value.path.length === 1) {
			return { enum: value.module.slice(WAM_ENUM_PREFIX.length) }
		}
	}

	throw new Error(`${what}: unknown WAM type ${String(value?.toString?.() ?? value)}`)
}

/** WAM (analytics) events, globals and enums. */
export const extractWam = source => {
	const enums = {}
	for (const name of source.names) {
		if (!name.startsWith(WAM_ENUM_PREFIX)) continue
		const exports = evaluateModule(source.get(name)).exports
		const values = Object.values(exports).filter(v => v && typeof v === 'object' && !(v instanceof ModuleRef))
		if (values.length !== 1 || !isKnown(values[0])) continue
		enums[name.slice(WAM_ENUM_PREFIX.length)] = sortObject(values[0])
	}

	const events = {}
	for (const name of source.names) {
		if (!name.endsWith('WamEvent') || name.startsWith('WAWebWamCodegen')) continue
		const mod = source.get(name)
		if (!mod?.deps.includes('WAWebWamCodegenUtils')) continue
		const { exports } = evaluateModule(mod)
		for (const call of collectCalls(exports)) {
			if (call.callee !== 'WAWebWamCodegenUtils.defineEvents') continue
			for (const [eventName, def] of Object.entries(call.args[0] ?? {})) {
				const [id, rawProps, weights, channel, privateStatsId] = def
				if (typeof id !== 'number') throw new Error(`WAM event ${eventName}: no id`)
				const props = {}
				for (const [prop, [propId, type]] of Object.entries(rawProps)) {
					props[prop] = { id: propId, type: wamType(type, `${eventName}.${prop}`) }
				}

				events[eventName] = {
					id,
					// Sampling weights for debug, internal and release builds.
					weights: requireKnown(weights, `${eventName} weights`),
					channel: channel ?? 'regular',
					...(typeof privateStatsId === 'number' ? { privateStatsId } : {}),
					props: sortObject(props)
				}
			}
		}
	}

	let globals
	const globalsModule = source.get('WAWebWamGlobals')
	if (globalsModule) {
		const call = collectCalls(evaluateModule(globalsModule).exports).find(
			c => c.callee === 'WAWebWamCodegenUtils.defineGlobal'
		)
		if (!call) throw new Error('WAWebWamGlobals: defineGlobal call not found')
		globals = {}
		for (const [name, [id, type, channels]] of Object.entries(call.args[0])) {
			globals[name] = { id, type: wamType(type, `global ${name}`), channels: requireKnown(channels, name) }
		}

		globals = sortObject(globals)
	}

	if (!Object.keys(events).length && !globals) return undefined
	return { events: sortObject(events), globals: globals ?? {}, enums: sortObject(enums) }
}

/** Selections at the root of a Relay operation: the MEX fields it queries, such as xwa2_newsletter. */
const rootFields = operation =>
	(operation?.selections ?? [])
		.filter(s => s && (s.kind === 'LinkedField' || s.kind === 'ScalarField') && typeof s.name === 'string')
		.map(s => s.name)

/** Persisted GraphQL (MEX) operations: name -> { id, kind, roots }. */
export const extractMex = source => {
	const operations = {}
	for (const name of source.names) {
		if (!name.startsWith('WA') || !name.endsWith('.graphql')) continue
		const value = evaluateModule(source.get(name)).exports.default
		const params = value?.params
		// Fragments have no params; only operations (queries, mutations, subscriptions) have an id.
		if (!params || typeof params.name !== 'string') continue
		let id = params.id
		// Some operations keep the id in a module of its own: `n("<Name>_facebookRelayOperation")`.
		if (id instanceof ModuleRef && id.path.length === 0) {
			const idModule = source.get(id.module)
			id = idModule ? evaluateModule(idModule).exports.default : undefined
		}

		if (typeof id !== 'string') continue
		operations[params.name] = {
			id,
			kind: params.operationKind,
			roots: rootFields(value.operation),
			variables: (value.operation?.argumentDefinitions ?? [])
				.map(a => a?.name)
				.filter(n => typeof n === 'string')
		}
	}

	return Object.keys(operations).length ? { operations: sortObject(operations) } : undefined
}

/** Media HKDF info strings (WAMediaHkdfInfo): media type -> info. */
export const extractMedia = source => {
	const mod = source.get('WAMediaHkdfInfo')
	if (!mod) return undefined
	const hkdfInfo = {}
	simple(mod.factory.body, {
		SwitchStatement(node) {
			let pending = []
			for (const c of node.cases) {
				if (c.test?.type === 'Literal') pending.push(c.test.value)
				const ret = c.consequent.find(s => s.type === 'ReturnStatement')
				if (ret?.argument?.type === 'Literal') {
					for (const type of pending) hkdfInfo[type] = ret.argument.value
					pending = []
				} else if (c.consequent.length) {
					pending = []
				}
			}
		}
	})
	if (!Object.keys(hkdfInfo).length) throw new Error('WAMediaHkdfInfo: no switch cases found')
	return { hkdfInfo: sortObject(hkdfInfo) }
}

/**
 * `partial` lists the keys whose entries come from many lazily loaded modules. A source without
 * those modules (the live bootstrap script) has only some of them, so those keys are merged into
 * the existing data instead of replacing it. Everything else comes from a single module and is
 * replaced whenever that module is found.
 */
const literalTuple = (values, indent) => `readonly [\n${values.map(v => `${indent}\t${v}`).join(',\n')}\n${indent}]`

/**
 * Exact types for the dictionaries, generated with the data: Baileys exposes them (BinaryNodeCodingOptions
 * is `typeof` its constants), so a changed dictionary shows up as a type change in its API check.
 */
const binaryDeclarations = ({ dictVersion, singleByteTokens, doubleByteTokens }) => {
	const single = literalTuple(singleByteTokens.map(t => JSON.stringify(t)), '')
	const double = literalTuple(
		doubleByteTokens.map(dict => literalTuple(dict.map(t => JSON.stringify(t)), '\t')),
		''
	)
	return [
		'// Generated by scripts/extract-data.mjs from data/binary.json. Do not edit.',
		'/** WABinary token dictionaries from WhatsApp Web (WAWapDict). */',
		'',
		'/** Dictionary version, sent in the connection header. */',
		`export declare const dictVersion: ${dictVersion}`,
		'/** Tokens encoded as one byte. Token `i` is byte `i + 1`; byte 0 is the empty list. */',
		`export declare const singleByteTokens: ${single}`,
		'/** Four dictionaries of up to 256 tokens, selected by the tags DICTIONARY_0 to DICTIONARY_3. */',
		`export declare const doubleByteTokens: ${double}`,
		'',
		'declare const data: {',
		'\tdictVersion: typeof dictVersion',
		'\tsingleByteTokens: typeof singleByteTokens',
		'\tdoubleByteTokens: typeof doubleByteTokens',
		'}',
		'export default data',
		''
	].join('\n')
}

export const EXTRACTORS = {
	binary: { extract: extractBinary, partial: [], declarations: binaryDeclarations },
	abprops: { extract: extractABProps, partial: [] },
	wam: { extract: extractWam, partial: ['events', 'enums'] },
	mex: { extract: extractMex, partial: ['operations'] },
	media: { extract: extractMedia, partial: [] }
}

// Re-exported for tests.
export { CallResult, FUNCTION, UNKNOWN }
