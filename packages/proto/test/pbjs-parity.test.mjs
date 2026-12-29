// Compares index.js with the static code protobufjs-cli generates from the same schema, for every type.
// That code is what this package used to ship, so a difference here is one that users can see.
//
// A second, made-up schema has every kind of field, also those the schema of WhatsApp Web does not use yet: an
// update could bring them any day.
//
// Values and bytes are random but the same on every run. To search further:
//   PARITY_SEED=7 PARITY_ROUNDS=20 pnpm --filter protococktail test

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { before, describe, it } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import Long from 'long'
import protobuf from 'protobufjs'
import minimal from 'protobufjs/minimal.js'
import { proto } from '../index.js'
import { generateIndexJs } from '../scripts/codegen.mjs'

const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const cache = join(pkgRoot, 'node_modules', '.cache')
const schema = protobuf.loadSync(join(pkgRoot, 'WAProto.proto'))
schema.resolveAll()

function everyKindOfField() {
	const kinds = ['double', 'float', 'int32', 'uint32', 'sint32', 'int64', 'uint64', 'sint64', 'fixed32', 'sfixed32', 'fixed64', 'sfixed64', 'bool', 'Kind', 'string', 'bytes', 'Leaf', 'Empty']
	const packable = kinds.slice(0, 14)
	const keys = ['int32', 'uint32', 'sint32', 'fixed32', 'sfixed32', 'string', 'bool', 'int64', 'uint64', 'sint64', 'fixed64', 'sfixed64']
	const fields = (prefix, first, declare, of = kinds) => of.map((kind, i) => `${declare(kind)} ${prefix}_${kind.toLowerCase()} = ${first + i}`)
	const lines = list => list.map(line => `${line};`).join(' ')
	const plain = lines(fields('plain', 20, kind => kind))
	const optional = lines(fields('optional', 40, kind => `optional ${kind}`))
	const choice = `oneof choice { ${lines(fields('choice', 60, kind => kind))} } oneof other { string second = 90; Leaf third = 3; }`
	const lists = lines(fields('list', 100, kind => `repeated ${kind}`)) + lines(fields('unpacked', 120, kind => `repeated ${kind}`, packable).map(line => `${line} [packed = false]`))
	const maps = lines(fields('map', 140, kind => `map<string, ${kind}>`)) + lines(fields('key', 160, key => `map<${key}, string>`, keys))
	// Out of order. More than a hundred fields, so that the generated code goes by the keys of a message, and fewer.
	const most = `${optional} ${choice} ${lists} ${maps}`
	const all = `${most} ${plain} string conversation = 2; Leaf image_message = 1;`
	return `syntax = "proto3"; package proto;
		enum Kind { ZERO = 0; ONE = 1; MINUS = -1; FAR = 100000; }
		enum Alias { option allow_alias = true; A = 0; B = 0; C = 1; D = 1; }
		message Leaf { optional string text = 1; Alias alias = 2; int32 last = 536870911; }
		message Empty {}
		message Plain { ${plain} } message Optional { ${optional} } message Choice { ${choice} optional int32 free = 1; }
		message Lists { ${lists} } message Maps { ${maps} } message Mixed { ${all} }
		message Message { ${all} } message ContextInfo { ${most} } message MessageKey { ${most} }`
}
const madeUp = protobuf.parse(everyKindOfField()).root
madeUp.resolveAll()

const types = []
const enums = []
const collect = parent => {
	for (const child of parent.nestedArray ?? []) {
		if (child instanceof protobuf.Type) types.push(child)
		if (child instanceof protobuf.Enum) enums.push(child)
		collect(child)
	}
}
collect(schema)
collect(madeUp)

const pathOf = type => type.fullName.slice('.proto.'.length)
// The class or enum in `proto` or `reference`, or in the code for the made-up schema that belongs to it.
const madeUpCode = new Map()
const at = (root, type) => pathOf(type).split('.').reduce((parent, name) => parent[name], type.root === madeUp ? madeUpCode.get(root) : root)
const isMessage = field => field.resolvedType instanceof protobuf.Type

let reference
before(async () => {
	mkdirSync(cache, { recursive: true })
	const pbjs = join(dirname(createRequire(import.meta.url).resolve('protobufjs-cli/package.json')), 'bin', 'pbjs')
	const options = ['-t', 'static-module', '-w', 'es6', '--no-beautify', '--no-bundle', '--no-delimited', '--no-verify', '--no-comments']
	const generate = async (name, path) => {
		const file = join(cache, `${name}.mjs`)
		// A root of its own, because index.js registers itself under the default one.
		execFileSync(process.execPath, [pbjs, ...options, '--root', name, '-o', file, path])
		const code = readFileSync(file, 'utf8').replace('import * as $protobuf from "protobufjs/minimal"', 'import $protobuf from "protobufjs/minimal.js"')
		writeFileSync(file, code)
		return (await import(pathToFileURL(file))).proto
	}
	reference = await generate('pbjs-reference', join(pkgRoot, 'WAProto.proto'))

	const [path, file] = [join(cache, 'every-kind.proto'), join(cache, 'every-kind.mjs')]
	writeFileSync(path, everyKindOfField())
	generateIndexJs(path, file)
	madeUpCode.set(proto, (await import(pathToFileURL(file))).proto).set(reference, await generate('every-kind-reference', path))

	// Where the reference is wrong: protobufjs always takes ten bytes for a 32-bit varint of more than five,
	// and returns a partial number for a 64-bit varint that is cut off at the end of the input.
	const { Reader } = minimal
	const varintLength = reader => {
		for (let i = 0; i < 10; i++) {
			if (reader.pos + i >= reader.len) throw RangeError('index out of range')
			if (reader.buf[reader.pos + i] < 128) return i + 1
		}
		throw Error('invalid varint encoding')
	}
	const { uint32 } = Reader.prototype
	Reader.prototype.uint32 = function () {
		const end = this.pos + varintLength(this)
		const value = uint32.call(end - this.pos > 5 ? Object.assign(Object.create(this), { len: this.pos + 10 }) : this)
		this.pos = end
		return value
	}
	for (const name of ['int64', 'uint64', 'sint64']) {
		const read = Reader.prototype[name]
		Reader.prototype[name] = function () {
			varintLength(this)
			return read.call(this)
		}
	}
})

// --- Random values and bytes ---

let state = 0
const random = () => {
	state = (state + 0x6d2b79f5) | 0
	let t = Math.imul(state ^ (state >>> 15), 1 | state)
	t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
	return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
const int = n => Math.floor(random() * n)
const pick = list => list[int(list.length)]
const chance = p => random() < p

const STRINGS = [
	'', 'a', 'x'.repeat(39), 'x'.repeat(40), 'y'.repeat(127), 'z'.repeat(128), 'é'.repeat(63), 'é'.repeat(64), '漢'.repeat(43), '😀'.repeat(32),
	'\ud800', `${'x'.repeat(38)}\ud83d`, `${'x'.repeat(39)}\ud83d`, `${'x'.repeat(200)}\udc00y`, `\ufeff${'b'.repeat(50)}`, '\0', '漢字'.repeat(4000)
]
const WRONG = [
	0, 1.5, -1, NaN, 3e9, -(2 ** 40), '', '12', '-7', 'abc', 'AQI', 'A-_B', '0', 'constructor', '__proto__', true, false, 5n, [], [1, 2], {}, null, undefined,
	{ low: 3, high: 0 }, { type: 'Buffer', data: [1] }
]
const INTEGERS = {
	int32: [0, 1, -1, 127, 128, 2147483647, -2147483648],
	uint32: [0, 1, 127, 128, 16384, 2097152, 268435456, 4294967295],
	int64: [0, -1, 4294967296, -(2 ** 40), '-9223372036854775808', Long.MAX_VALUE, Long.MIN_VALUE, 1700000000],
	uint64: [0, 128, 2 ** 53, '18446744073709551615', Long.MAX_UNSIGNED_VALUE, 1700000000]
}
Object.assign(INTEGERS, { sint32: INTEGERS.int32, sfixed32: INTEGERS.int32, fixed32: INTEGERS.uint32 })
Object.assign(INTEGERS, { sint64: INTEGERS.int64, sfixed64: INTEGERS.int64, fixed64: INTEGERS.uint64 })

// Also the hashes that decode() makes of 64-bit keys.
const LONG_KEYS = [0, 5, '-9223372036854775808', '18446744073709551615', ...[1, -2, 2 ** 40].map(value => minimal.util.longToHash(Long.fromNumber(value)))]

function randomValue(field, depth, wrong) {
	if (wrong && chance(0.3)) return pick(WRONG)
	if (field.resolvedType instanceof protobuf.Enum) {
		const [name, value] = pick(Object.entries(field.resolvedType.values))
		return chance(0.1) ? pick([9999, -0]) : wrong && chance(0.5) ? name : value
	}
	if (field.resolvedType) return randomObject(field.resolvedType, depth + 1, wrong)
	switch (field.type) {
		case 'double': case 'float': return pick([0, -0, 1.5, NaN, -Infinity, 1e300])
		case 'bool': return chance(0.5)
		case 'string': return pick(STRINGS)
		case 'bytes': return pick([Buffer.alloc(0), new Uint8Array([255, 0, 128]), Buffer.alloc(127, 7), Buffer.alloc(128, 9), Buffer.alloc(int(20000), 3)])
		default: return pick(INTEGERS[field.type])
	}
}

function randomObject(type, depth = 0, wrong = false, count = pick([0, 1, 2, 3, 8])) {
	const object = {}
	for (let i = 0; i < count && type.fieldsArray.length; i++) {
		const field = count < type.fieldsArray.length ? pick(type.fieldsArray) : type.fieldsArray[i]
		if (!field || (depth > 3 && isMessage(field))) continue
		const value = () => randomValue(field, depth, wrong)
		if (field.map) {
			const key = () => pick(field.keyType === 'string' ? ['a', '', '__proto__', 'constructor'] : field.keyType === 'bool' ? ['false', 'true', 0] : field.keyType.endsWith('64') ? LONG_KEYS : [0, 5, 4294967295])
			object[field.name] = Object.fromEntries(Array.from({ length: int(3) }, () => [key(), value()]))
		} else object[field.name] = field.repeated && !(wrong && chance(0.2)) ? Array.from({ length: int(4) }, value) : value()
	}
	return object
}

const varint = (value, length = 0) => {
	const bytes = []
	for (let rest = BigInt.asUintN(64, BigInt(value)); rest > 127n || bytes.length + 1 < length; rest >>= 7n) bytes.push(Number(rest & 127n) | 128)
	return [...bytes, Number(BigInt.asUintN(64, BigInt(value)) >> BigInt(7 * bytes.length))]
}
const randomBytes = length => Array.from({ length }, () => int(256))
const INVALID_UTF8 = [[0xff], [0xc0, 0x80], [0xed, 0xa0, 0x80], [0xf0, 0x80, 0x80, 0x80], [0xe2, 0x82], [0xf0, 0x9f, 0x98], [0x80], [0xc3]]
const WIRE = { double: 1, fixed64: 1, sfixed64: 1, string: 2, bytes: 2, float: 5, fixed32: 5, sfixed32: 5 }

function delimited(bytes) {
	const wrongLength = chance(0.02) ? pick([-1, 1, 1000, 4294967295]) : 0
	return [...varint(Math.max(0, bytes.length + wrongLength)), ...bytes]
}

function randomPayload(field, depth) {
	if (isMessage(field)) return delimited(randomWire(field.resolvedType, depth + 1))
	if (field.type === 'string') return delimited([...Buffer.from(pick(['', 'ab', 'é漢😀', 'q'.repeat(50)])), ...(chance(0.4) ? pick(INVALID_UTF8) : [])])
	if (field.type === 'bytes') return delimited(randomBytes(int(20)))
	if (WIRE[field.type]) return randomBytes(WIRE[field.type] === 1 ? 8 : 4)
	return chance(0.8) ? varint(pick([0, 1, 127, 300, 4294967295, -1, 1n << 62n])) : varint(pick([1, -1]), 2 + int(9))
}

// Bytes in the wire format for `type`, with unknown fields, groups, repeated and wrongly encoded ones.
function randomWire(type, depth = 0) {
	const out = []
	for (let i = depth > 4 ? 0 : int(5); i > 0; i--) {
		const field = type.fieldsArray.length && chance(0.9) ? pick(type.fieldsArray) : undefined
		if (!field) {
			const id = pick([1000, 536870911, 0]) * 8
			out.push(...pick([[...varint(id), ...varint(-1)], [...varint(id + 1), ...randomBytes(8)], [...varint(id + 2), 2, 0, 0], [...varint(id + 3), 8, 1, ...varint(id + 4)], [...varint(id + 5), ...randomBytes(4)], varint(id + 6)]))
		} else if (field.map) {
			const key = field.keyType === 'string' ? [10, ...delimited([...Buffer.from(pick(['__proto__', 'a', '']))])] : WIRE[field.keyType] ? [8 + WIRE[field.keyType], ...randomBytes(WIRE[field.keyType] === 1 ? 8 : 4)] : [8, ...varint(int(400))]
			const value = [16 + (isMessage(field) ? 2 : (WIRE[field.type] ?? 0)), ...randomPayload(field, depth)]
			out.push(...varint(field.id * 8 + 2), ...delimited([...(chance(0.9) ? key : []), ...(chance(0.8) ? value : []), ...(chance(0.1) ? [24, 1] : [])]))
		} else if (field.repeated && !isMessage(field) && WIRE[field.type] !== 2 && chance(0.6)) {
			out.push(...varint(field.id * 8 + 2), ...delimited(Array.from({ length: int(5) }, () => randomPayload(field, depth)).flat()))
		} else {
			const wire = isMessage(field) ? 2 : (WIRE[field.type] ?? 0)
			// Twice in a row, a message replaces the one before it.
			for (let n = chance(0.1) ? 2 : 1; n > 0; n--) out.push(...varint(field.id * 8 + (chance(0.02) ? int(8) : wire), chance(0.05) ? 5 : 0), ...randomPayload(field, depth))
		}
	}
	return out
}

function damage(bytes) {
	if (!bytes.length || chance(0.5)) return bytes
	if (chance(0.5)) return bytes.slice(0, int(bytes.length))
	const copy = [...bytes]
	copy[int(copy.length)] = int(256)
	return copy
}

// --- Comparing ---

// A string that shows everything a caller can tell apart: classes, key order, holes, -0, Buffer or not.
function show(value) {
	if (typeof value === 'string') return JSON.stringify(value)
	if (value?.get) return 'getter'
	if (typeof value !== 'object' || value === null) return Object.is(value, -0) ? '-0' : `${typeof value} ${String(value)}`
	if (Long.isLong(value)) return `Long ${value} ${value.unsigned}`
	if (value instanceof Uint8Array) return `${value.constructor.name} ${Buffer.from(value).toString('hex')}`
	if (Array.isArray(value)) return `[${Array.from(value, show)}]`
	const name = Object.getPrototypeOf(value)?.constructor.name
	return `${name}{${Object.keys(value).map(key => `${key}:${show(value[key])}`)}}`
}

function run(action) {
	try {
		return show(action())
	} catch (error) {
		return `throws ${error.constructor.name}`
	}
}

function same(type, what, action, input) {
	const [expected, actual] = [run(() => action(at(reference, type), reference)), run(() => action(at(proto, type), proto))]
	if (expected !== actual) assert.equal(actual, expected, `${pathOf(type)}: ${what} differs for ${show(input()).slice(0, 2000)}`)
}

// Every own property of an object, in order, with its kind: value or accessor, attributes, type, and for a function
// its name and number of parameters. A getter in place of a value is a difference even if it returns the same.
function shape(object) {
	return Object.getOwnPropertyNames(object).map(key => {
		const { value, get, set, writable, enumerable, configurable } = Object.getOwnPropertyDescriptor(object, key)
		const kind = get || set ? `accessor ${typeof get} ${typeof set}` : typeof value === 'function' ? `function ${value.name}/${value.length}` : typeof value
		return `${key}: ${kind} ${writable} ${enumerable} ${configurable}`
	})
}

function sameKinds() {
	assert.deepEqual(shape(proto), shape(reference), 'proto')
	assert.equal(Object.getPrototypeOf(proto), Object.getPrototypeOf(reference))
	for (const type of types) {
		const kinds = root => {
			const cls = at(root, type)
			const message = new cls()
			return {
				class: [typeof cls, String(cls), Object.getPrototypeOf(cls) === Function.prototype, Object.isExtensible(cls)],
				members: shape(cls),
				prototype: [Object.getPrototypeOf(cls.prototype) === Object.prototype, cls.prototype.constructor === cls, ...shape(cls.prototype)],
				message: [message instanceof cls, cls.create() instanceof cls, message.constructor === cls, ...shape(message)]
			}
		}
		const [actual, expected] = [kinds(proto), kinds(reference)]
		// The source text differs, but both have to be functions and not classes, which need `new`.
		for (const { class: facts } of [actual, expected]) facts[1] = facts[1].startsWith('function')
		assert.deepEqual(actual, expected, pathOf(type))
	}
	for (const type of enums) {
		const kinds = root => [at(root, type), Object.getPrototypeOf(at(root, type))].map(shape)
		assert.deepEqual(kinds(proto), kinds(reference), pathOf(type))
		assert.equal(Object.getPrototypeOf(Object.getPrototypeOf(at(proto, type))), Object.prototype, pathOf(type))
	}
}

const rounds = Number(process.env.PARITY_ROUNDS ?? 1)
function forEveryType(name, check) {
	it(name, () => {
		for (let round = 0; round < rounds; round++) {
			for (const [i, type] of types.entries()) {
				// The made-up types are few, and most of them have more than a hundred fields.
				for (let n = type.root === madeUp ? 20 : 1; n > 0; n--) check(type, (Number(process.env.PARITY_SEED ?? 1) + round) * 100_000 + i + n * 1009)
			}
		}
	})
}

// --- Tests ---

describe('index.js against protobufjs-cli output', () => {
	// First here, before anything is used, and once more at the end.
	it('has the same kind of every message, enum, member and property', sameKinds)

	forEveryType('has the same classes, members, prototypes and defaults', type => {
		const members = object => Object.keys(object).map(key => `${key}:${typeof object[key]}:${object[key]?.name}`)
		same(type, 'static members', cls => members(cls), () => type.name)
		same(type, 'name and type url', cls => [cls.name, cls.getTypeUrl(), cls.getTypeUrl('x')], () => type.name)
		same(type, 'prototype', cls => Object.keys(cls.prototype).map(key => [key, typeof cls.prototype[key] === 'function' ? 0 : cls.prototype[key]]), () => type.name)
		same(type, 'accessors', cls => Object.getOwnPropertyNames(cls.prototype).sort(), () => type.name)
		for (const oneof of type.oneofsArray) {
			same(type, `oneof ${oneof.name}`, cls => {
				const field = oneof.oneof.at(-1)
				const message = cls.create({ [field]: 1 })
				const before = message[oneof.name]
				message[oneof.name] = field
				const kept = { ...message }
				message[oneof.name] = 'other'
				return [before, kept, message, message[oneof.name], Object.assign(cls.create(), { [field]: null })[oneof.name]]
			}, () => oneof.name)
		}
	})

	it('has the same enums', () => {
		for (const type of enums) {
			const entries = root => [Object.entries(at(root, type)), Object.entries(Object.getPrototypeOf(at(root, type)))]
			assert.deepEqual(entries(proto), entries(reference), pathOf(type))
		}
	})

	const OPTIONS = [{}, { longs: String, enums: String, bytes: String }, { longs: Number, bytes: Array }, { defaults: true, oneofs: true, longs: BigInt }, { arrays: true, objects: true, json: true }, { oneofs: true }]
	const checkObject = (type, seed, wrong, count) => {
		const make = () => {
			state = seed
			return randomObject(type, 0, wrong, count)
		}
		const options = OPTIONS[seed % OPTIONS.length]
		same(type, 'create', cls => cls.create(make()), make)
		same(type, 'encode', cls => cls.encode(make()).finish(), make)
		same(type, 'encode into a writer', cls => cls.encode(make(), minimal.Writer.create().uint32(10).fork()).ldelim().uint32(7).finish(), make)
		same(type, 'fromObject', cls => cls.fromObject(make()), make)
		same(type, 'toObject', cls => cls.toObject(cls.fromObject(make()), options), make)
		// protobufjs cannot turn a 64-bit value into a string or number when it is not a Long; this package can.
		if (!options.longs) same(type, 'toObject of a plain object', cls => cls.toObject(make(), options), make)
		same(type, 'JSON', cls => JSON.stringify(cls.fromObject(make())), make)
		same(type, 'round trip', cls => cls.decode(cls.encode(cls.fromObject(make())).finish()), make)
	}
	forEveryType('takes and rejects no message at all alike', type => {
		for (const nothing of [null, undefined]) {
			same(type, 'encode', cls => cls.encode(nothing).finish(), () => nothing)
			same(type, 'encode into a writer', cls => cls.encode(nothing, minimal.Writer.create().uint32(5)).finish(), () => nothing)
			same(type, 'toObject', cls => cls.toObject(nothing), () => nothing)
		}
	})
	forEveryType('converts and encodes every field alike', (type, seed) => checkObject(type, seed, false, type.fieldsArray.length))
	forEveryType('converts and encodes random objects alike', (type, seed) => checkObject(type, seed, false))
	forEveryType('treats values of the wrong type alike', (type, seed) => checkObject(type, seed, true))

	// WhatsApp Web drops a whole message when a list arrives packed that it does not mark as packed.
	it('writes every list of numbers packed or unpacked as the schema says, and reads both', () => {
		state = Number(process.env.PARITY_SEED ?? 1)
		const forms = new Set()
		for (const type of types) {
			for (const field of type.fieldsArray) {
				if (!field.repeated || isMessage(field) || WIRE[field.type] === 2) continue
				const write = field.resolvedType ? 'int32' : field.type
				const wire = WIRE[field.type] ?? 0
				for (let round = 0; round < 10 * rounds; round++) {
					const values = Array.from({ length: 1 + int(5) }, () => randomValue(field, 0, false))
					const input = () => ({ [field.name]: values })
					same(type, `encode ${field.name}`, cls => cls.encode(input()).finish(), input)
					const bytes = at(proto, type).encode(input()).finish()
					assert.equal(minimal.Reader.create(bytes).uint32() & 7, field.packed ? 2 : wire, `${pathOf(type)}.${field.name}`)
					forms.add(field.packed)

					const unpacked = (writer, list) => list.reduce((w, value) => w.uint32(field.id * 8 + wire)[write](value), writer)
					const packed = (writer, list) => list.reduce((w, value) => w[write](value), writer.uint32(field.id * 8 + 2).fork()).ldelim()
					const split = int(values.length + 1)
					const inputs = [
						unpacked(minimal.Writer.create(), values),
						packed(minimal.Writer.create(), values),
						packed(unpacked(minimal.Writer.create(), values.slice(0, split)), values.slice(split))
					].map(writer => writer.finish())
					for (const bytes of inputs) {
						same(type, `decode ${field.name}`, cls => cls.decode(bytes), () => bytes)
						assert.equal(show(at(proto, type).decode(bytes)), show(at(proto, type).decode(inputs[0])), `${pathOf(type)}.${field.name}`)
					}
				}
			}
		}
		assert.deepEqual([...forms].sort(), [false, true], 'the schema has lists of both kinds')
	})

	forEveryType('reads hidden fields, and leaves unknown properties alone', (type, seed) => {
		const make = () => {
			state = seed
			const object = randomObject(type)
			for (const key of Object.keys(object)) Object.defineProperty(object, key, { enumerable: false })
			return Object.defineProperty(object, 'unknown', {
				enumerable: true,
				get() {
					throw new Error('nothing should read this')
				}
			})
		}
		const input = () => Object.getOwnPropertyDescriptors(make())
		same(type, 'encode', cls => cls.encode(make()).finish(), input)
		same(type, 'fromObject', cls => cls.fromObject(make()), input)
		same(type, 'toObject', cls => cls.toObject(make()), input)
	})

	forEveryType('fromObject() returns a message as it is, and rejects what is no object or list with the same error', type => {
		const error = action => {
			try {
				return `returns ${show(action())}`
			} catch (error) {
				return `${error.constructor.name}: ${error.message}`
			}
		}
		const message = at(proto, type).create()
		assert.equal(at(proto, type).fromObject(message), message, pathOf(type))
		const inputs = [5, 'text', null, undefined]
		for (const field of type.fieldsArray) if (field.repeated || field.map || isMessage(field)) inputs.push({ [field.name]: 5 }, { [field.name]: 'text' })
		for (const input of inputs) {
			const [actual, expected] = [proto, reference].map(root => error(() => at(root, type).fromObject(input)))
			assert.equal(actual, expected, `${pathOf(type)}: ${show(input)}`)
		}
	})

	it('treats every field of Message alike, alone and before or after another', () => {
		const type = types.find(type => pathOf(type) === 'Message')
		for (const [seed, field] of type.fieldsArray.entries()) {
			const value = () => {
				state = seed
				return randomValue(field, 2)
			}
			for (const make of [
				() => ({ [field.name]: value() }),
				() => ({ [field.name]: value(), stickerMessage: { url: 'u' }, unknown: 1 }),
				() => ({ stickerMessage: { url: 'u' }, unknown: 1, [field.name]: value() }),
				() => ({ stickerMessage: null, [field.name]: value() }),
				() => ({ stickerMessage: { url: 'u' }, [field.name]: 5 })
			]) {
				same(type, 'encode', cls => cls.encode(make()).finish(), make)
				same(type, 'fromObject', cls => cls.fromObject(make()), make)
				for (const options of [undefined, ...OPTIONS]) same(type, 'toObject', cls => cls.toObject(cls.fromObject(make()), options), make)
			}
		}
	})

	it('gives the same bytes however the writer of encode() is used', () => {
		const messages = [{}, { conversation: 'x' }, { conversation: 'y'.repeat(300) }, { imageMessage: { jpegThumbnail: Buffer.alloc(9000, 3) }, messageContextInfo: { messageSecret: Buffer.alloc(32, 7) } }]
		for (let round = 0; round < 3000 * rounds; round++) {
			const use = root => {
				state = round
				const writer = root.Message.encode(pick(messages))
				const results = []
				const log = []
				for (let steps = 2 + int(10); steps > 0; steps--) {
					const step = pick(['finish', 'finish', 'write', 'fork', 'ldelim', 'reset', 'encode', 'change a result'])
					log.push(step)
					if (step === 'finish') results.push(writer.finish())
					else if (step === 'write') writer.uint32(int(1e6)).string('text')
					else if (step === 'encode') root.Message.encode(pick(messages), writer)
					else if (step !== 'change a result') writer[step]()
					// Not the first one: the writer may still use its bytes.
					else if (results.length > 1) pick(results.slice(1)).fill(int(256))
					log.push(results.map(show))
				}
				return log
			}
			assert.deepEqual(use(proto), use(reference), `round ${round}`)
		}
	})

	it('gives a map entry without a value or a key the same default', () => {
		let maps = 0
		for (const type of types) {
			for (const field of type.fieldsArray.filter(field => field.map)) {
				maps++
				const key = field.keyType === 'string' ? [10, 1, 97] : WIRE[field.keyType] ? [8 + WIRE[field.keyType], 7, ...Array(WIRE[field.keyType] === 1 ? 7 : 3).fill(0)] : [8, 7]
				const value = [16 + (isMessage(field) ? 2 : (WIRE[field.type] ?? 0)), ...(isMessage(field) ? [0] : WIRE[field.type] === 2 ? [1, 65] : Array(WIRE[field.type] ? (WIRE[field.type] === 1 ? 8 : 4) : 1).fill(1))]
				for (const entry of [[], key, value, [...key, ...value]]) {
					const bytes = Buffer.from([...varint(field.id * 8 + 2), entry.length, ...entry])
					same(type, `entry of ${field.name}`, cls => cls.decode(bytes), () => bytes)
				}
			}
		}
		assert.ok(maps > 50, 'the made-up schema has maps of every kind')
	})

	it('leaves out map values it cannot convert, as protobufjs does', () => {
		const type = types.find(type => type.root === madeUp && pathOf(type) === 'Maps')
		for (const key of ['a', '__proto__']) {
			for (const input of [{ mapBytes: { [key]: 5 } }, { mapKind: { [key]: 'no such name' } }]) {
				same(type, 'keys after fromObject', cls => Object.values(cls.fromObject(input)).map(map => Object.getOwnPropertyNames(map)), () => input)
			}
		}
	})

	forEveryType('treats inherited values alike', (type, seed) => {
		const make = () => {
			state = seed
			return Object.create(randomObject(type))
		}
		const input = () => Object.getPrototypeOf(make())
		same(type, 'encode', cls => cls.encode(make()).finish(), input)
		same(type, 'fromObject', cls => cls.fromObject(make()), input)
		same(type, 'toObject', cls => cls.toObject(make()), input)
	})

	forEveryType('reads lists and maps that a program put on the prototype of a class', (type, seed) => {
		const names = type.fieldsArray.filter(field => field.repeated || field.map).map(field => field.name)
		if (!names.length) return
		const make = () => {
			state = seed
			return randomObject(type, 0, false, type.fieldsArray.length)
		}
		const prototypes = [at(proto, type).prototype, at(reference, type).prototype]
		const defaults = prototypes.map(prototype => Object.fromEntries(names.map(name => [name, prototype[name]])))
		try {
			for (const prototype of prototypes) for (const name of names) prototype[name] = make()[name]
			same(type, 'encode', cls => cls.encode(Object.create(cls.prototype)).finish(), make)
			same(type, 'toObject', cls => cls.toObject(Object.create(cls.prototype)), make)
		} finally {
			for (const [i, prototype] of prototypes.entries()) Object.assign(prototype, defaults[i])
		}
	})

	forEveryType('converts nested messages with the functions their classes have at that time', (type, seed) => {
		const make = () => {
			state = seed
			return randomObject(type)
		}
		const nested = new Set(type.fieldsArray.filter(isMessage).map(field => field.resolvedType))
		nested.delete(type)
		const originals = [proto, reference].flatMap(root => [...nested].map(child => [at(root, child), { ...at(root, child) }]))
		try {
			for (const [cls] of originals) {
				cls.fromObject = (object, depth) => cls.create({ replaced: `fromObject ${depth}` })
				cls.toObject = (message, options, depth) => ({ replaced: `toObject ${depth}` })
			}
			same(type, 'fromObject', cls => cls.fromObject(make()), make)
			same(type, 'toObject', cls => cls.toObject(make()), make)
		} finally {
			for (const [cls, { fromObject, toObject }] of originals) Object.assign(cls, { fromObject, toObject })
		}
	})

	forEveryType('decodes valid, damaged and hostile bytes alike', (type, seed) => {
		state = seed
		for (let i = 0; i < 12; i++) {
			const bytes = Buffer.from(damage(randomWire(type)))
			// In the middle of a larger buffer, so that reading past the end would show.
			const around = Buffer.concat([Buffer.alloc(9, 1), bytes, Buffer.from('after')])
			const inside = around.subarray(9, 9 + bytes.length)
			const input = () => bytes
			same(type, 'decode(Buffer)', cls => cls.decode(inside), input)
			same(type, 'decode(Uint8Array)', cls => cls.decode(new Uint8Array(around).subarray(9, 9 + bytes.length)), input)
			same(type, 'decode(Reader, length)', cls => {
				const reader = minimal.Reader.create(around.subarray(9))
				return [cls.decode(reader, bytes.length), reader.pos, reader.len]
			}, input)
			same(type, 'decode, toObject and encode', cls => [cls.toObject(cls.decode(inside), OPTIONS[3]), cls.encode(cls.decode(inside)).finish()], input)
		}
	})

	// A caller's own Reader or Writer, to check or change values: it has to see every call it saw before, and what it
	// returns has to count. As a subclass, and as an instance with methods of its own.
	const spy = (object, log, change) => {
		const methods = new Set()
		for (let proto = Object.getPrototypeOf(object); proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
			for (const key of Object.getOwnPropertyNames(proto)) if (key !== 'constructor' && typeof object[key] === 'function') methods.add(key)
		}
		const spies = {}
		for (const key of methods) {
			const method = object[key]
			spies[key] = function (...args) {
				log.push(`${key}(${args.map(arg => (typeof arg === 'function' ? 'function' : show(arg)))})`)
				return change(key, args, changed => method.apply(this, changed))
			}
		}
		return spies
	}
	const spied = (object, how, log, change) => {
		const spies = spy(object, log, change)
		return how === 'subclass' ? Object.setPrototypeOf(object, Object.assign(Object.create(Object.getPrototypeOf(object)), spies)) : Object.assign(object, spies)
	}
	const changeRead = (key, args, call) => (key === 'string' ? `${call(args)}!` : key === 'bool' ? !call(args) : call(args))
	const changeWritten = (key, args, call) => call(key === 'string' ? [`${args[0]}!`] : key === 'bool' ? [!args[0]] : args)

	forEveryType('calls the same methods of a Reader or Writer of the caller, and uses what they return', (type, seed) => {
		const { Reader, BufferReader, Writer, BufferWriter } = minimal
		state = seed
		const how = pick(['subclass', 'instance'])
		const inputs = [randomWire(type), damage(randomWire(type))].map(bytes => [Buffer.from(bytes), pick([Reader, BufferReader]), pick([undefined, 1000 * 8 + 4])])
		for (const [bytes, Base, group] of inputs) {
			for (const length of [undefined, bytes.length]) {
				same(type, `decode with a ${how} of ${Base.name}`, cls => {
					const log = []
					const reader = spied(new Base(Buffer.concat([bytes, Buffer.from(length === undefined ? [] : [1, 2])])), how, log, changeRead)
					return [run(() => cls.decode(reader, length, group)), reader.pos, reader.len, log]
				}, () => bytes)
			}
		}
		const make = () => {
			state = seed
			return randomObject(type)
		}
		for (const Base of [Writer, BufferWriter]) {
			same(type, `encode with a ${how} of ${Base.name}`, cls => {
				const log = []
				const writer = spied(new Base(), how, log, changeWritten)
				return [cls.encode(make(), writer) === writer, writer.finish(), log]
			}, make)
		}
	})

	forEveryType('stops at the end of a group, as protobufjs does for the ones it reads itself', (type, seed) => {
		state = seed
		const bytes = Buffer.from([...randomWire(type), ...varint(1000 * 8 + 4), 1, 2, 3])
		same(type, 'decode', cls => {
			const reader = minimal.Reader.create(bytes)
			return [cls.decode(reader, undefined, 1000 * 8 + 4), reader.pos, reader.len]
		}, () => bytes)
	})

	it('still has the same kinds after all of them were used', sameKinds)
})
