#!/usr/bin/env node
// Generates compact, lazy-loaded, flat-buffer ESM bindings (index.js) from WAProto.proto.
// Replaces pbjs static-module JS output while preserving the exact public API and index.d.ts.

import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import protobuf from 'protobufjs'

const here = dirname(fileURLToPath(import.meta.url))
const pkgRoot = resolve(here, '..')

const TYPE_CODES = {
	double: 0,
	float: 1,
	int32: 2,
	uint32: 3,
	sint32: 4,
	int64: 5,
	uint64: 6,
	sint64: 7,
	fixed32: 8,
	sfixed32: 9,
	fixed64: 10,
	sfixed64: 11,
	bool: 12,
	string: 13,
	bytes: 14
}

function getTypeCode(field) {
	if (field.map) return 17
	if (field.resolvedType) {
		return field.resolvedType instanceof protobuf.Enum ? 15 : 16
	}
	const tc = TYPE_CODES[field.type]
	if (tc === undefined) throw new Error(`Unsupported proto type: ${field.type}`)
	return tc
}

function getMapKeyVal(field) {
	const kt = TYPE_CODES[field.keyType]
	if (kt === undefined) throw new Error(`Unsupported map key type: ${field.keyType}`)
	let vt
	if (field.resolvedType) {
		vt = field.resolvedType instanceof protobuf.Enum ? 15 : 16
	} else {
		vt = TYPE_CODES[field.type]
	}
	return kt | (vt << 8)
}

function fullPath(obj) {
	// obj.fullName is e.g. ".proto.Message.ImageMessage" -> strip leading "."
	return obj.fullName.replace(/^\./, '')
}

function emitEnum(en) {
	const pairs = []
	for (const [k, v] of Object.entries(en.values)) {
		pairs.push(JSON.stringify(k), String(v))
	}
	return `$E([${pairs.join(',')}])`
}

function emitMessage(type) {
	const name = fullPath(type)
	const sortedFields = [...type.fieldsArray].sort((a, b) => a.id - b.id)
	const fieldDescs = sortedFields.map(f => {
		const tc = getTypeCode(f)
		let flags = 0
		if (f.repeated) {
			flags |= 1
			if (f.packed && tc !== 13 && tc !== 14 && tc !== 16) flags |= 2
		} else if (f.options?.proto3_optional) {
			flags |= 4
		}
		const parts = [String(f.id), JSON.stringify(f.name), String(tc), String(flags)]
		if (tc === 15 || tc === 16) {
			parts.push(JSON.stringify(fullPath(f.resolvedType)))
		} else if (tc === 17) {
			parts.push(f.resolvedType ? JSON.stringify(fullPath(f.resolvedType)) : '0')
			parts.push(String(getMapKeyVal(f)))
		}
		return `[${parts.join(',')}]`
	})

	// Real oneofs only (exclude proto3_optional synthetic oneofs)
	const realOneofs = []
	for (const o of type.oneofsArray) {
		if (o.oneof.every(fname => type.fields[fname]?.options?.proto3_optional)) continue
		realOneofs.push(JSON.stringify(o.name), JSON.stringify(o.oneof))
	}
	const oneofArg = realOneofs.length ? `[${realOneofs.join(',')}]` : '0'

	// Nested types and enums attached lazily onto the message constructor
	const nestedEntries = []
	for (const n of type.nestedArray) {
		if (n instanceof protobuf.Enum) {
			nestedEntries.push(`$lazy(C,${JSON.stringify(n.name)},()=>${emitEnum(n)});`)
		} else if (n instanceof protobuf.Type) {
			nestedEntries.push(`$lazy(C,${JSON.stringify(n.name)},()=>${emitMessage(n)});`)
		}
	}
	const nestedArg = nestedEntries.length ? `C=>{${nestedEntries.join('')}}` : '0'

	return `$M(${JSON.stringify(name)},[${fieldDescs.join(',')}],${oneofArg},${nestedArg})`
}

export function generateIndexJs(protoPath, outputPath) {
	const root = protobuf.loadSync(protoPath)
	root.resolveAll()

	const protoNs = root.lookup('proto')
	if (!protoNs) throw new Error('Expected top-level namespace "proto" in WAProto.proto')

	const runtime = readFileSync(join(here, 'runtime.js'), 'utf8')
	const lines = [
		'/*eslint-disable*/',
		runtime.trim(),
		'',
		'export const proto = ($root.proto = {});'
	]

	for (const n of protoNs.nestedArray) {
		if (n instanceof protobuf.Enum) {
			lines.push(`$lazy(proto,${JSON.stringify(n.name)},()=>${emitEnum(n)});`)
		} else if (n instanceof protobuf.Type) {
			lines.push(`$lazy(proto,${JSON.stringify(n.name)},()=>${emitMessage(n)});`)
		}
	}

	writeFileSync(outputPath, lines.join('\n') + '\n', 'utf8')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const protoPath = process.argv[2] ? resolve(process.argv[2]) : join(pkgRoot, 'WAProto.proto')
	const outPath = process.argv[3] ? resolve(process.argv[3]) : join(pkgRoot, 'index.js')
	generateIndexJs(protoPath, outPath)
	console.log(`Generated ${outPath}`)
}
