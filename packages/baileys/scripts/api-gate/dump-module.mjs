// Child process: import ONE module of an installed baileys package and print its runtime
// export surface as a flat map of `path -> descriptor`.
//
// Run in a fresh process per module so that import order (and therefore ESM cycle/TDZ
// behaviour) matches a consumer who deep-imports this file first.
//
// usage: node dump-module.mjs <moduleFile> <waProtoFile|-> <outFile>
// output: JSON written to <outFile> (a file, not stdout: stdout pipes are async on macOS and
// the WAProto dump is large; also keeps module import-time logging out of the result).

import { writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const MAX_DEPTH = 12
const MAX_ENTRIES = 400_000
const MAX_ARRAY_ITEMS = 64
const SKIP_FN_PROPS = new Set(['length', 'name', 'prototype', 'arguments', 'caller'])

const [moduleFile, protoFile, outFile] = process.argv.slice(2)

const out = payload => {
	writeFileSync(outFile, JSON.stringify(payload))
}

const isClass = fn => {
	try {
		return /^class[\s{]/.test(Function.prototype.toString.call(fn))
	} catch {
		return false
	}
}

// Only walk into "data-like" objects: plain objects, Object.create(plain) chains (protobufjs
// enums) and arrays. Class instances (loggers, caches, Long, ...) belong to dependencies and
// are recorded as an opaque `object`.
const isWalkable = obj => {
	if (Array.isArray(obj)) return true
	let proto = Object.getPrototypeOf(obj)
	while (proto && proto !== Object.prototype) {
		const ctor = Object.getOwnPropertyDescriptor(proto, 'constructor')
		if (ctor && ctor.value !== Object) return false
		proto = Object.getPrototypeOf(proto)
	}

	return true
}

const describePrimitive = v => {
	switch (typeof v) {
		case 'string':
			return `string:${JSON.stringify(v)}`
		case 'number':
			return `number:${Number.isNaN(v) ? 'NaN' : String(v)}`
		case 'boolean':
			return `boolean:${v}`
		case 'bigint':
			return `bigint:${v}`
		case 'undefined':
			return 'undefined'
		case 'symbol':
			return 'symbol'
		default:
			return null
	}
}

const run = async () => {
	const entries = {}
	let count = 0
	let truncated = false

	const set = (path, desc) => {
		if (count >= MAX_ENTRIES) {
			truncated = true
			return false
		}

		entries[path] = desc
		count++
		return true
	}

	let protoRef

	const walk = (path, value, depth, ancestors) => {
		if (value === null) return set(path, 'null')
		const prim = describePrimitive(value)
		if (prim !== null) return set(path, prim)

		if (protoRef && value === protoRef && path !== 'proto') {
			return set(path, 'ref:WAProto.proto')
		}

		if (ancestors.has(value)) return set(path, 'circular')

		if (typeof value === 'function') {
			set(path, isClass(value) ? 'class' : 'function')
			if (depth >= MAX_DEPTH) return
			ancestors.add(value)
			for (const key of Object.getOwnPropertyNames(value)) {
				if (SKIP_FN_PROPS.has(key)) continue
				walkProperty(`${path}.${key}`, value, key, depth + 1, ancestors)
			}

			const proto = value.prototype
			if (proto && typeof proto === 'object') {
				for (const key of Object.getOwnPropertyNames(proto)) {
					if (key === 'constructor') continue
					walkProperty(`${path}#${key}`, proto, key, depth + 1, ancestors, true)
				}
			}

			ancestors.delete(value)
			return
		}

		if (Array.isArray(value)) {
			set(path, 'array')
			if (depth >= MAX_DEPTH) return
			ancestors.add(value)
			value.slice(0, MAX_ARRAY_ITEMS).forEach((item, i) => walk(`${path}[${i}]`, item, depth + 1, ancestors))
			ancestors.delete(value)
			return
		}

		if (!isWalkable(value)) return set(path, 'object:opaque')

		set(path, 'object')
		if (depth >= MAX_DEPTH) return
		ancestors.add(value)
		for (const key of Object.keys(value)) {
			walkProperty(`${path}.${key}`, value, key, depth + 1, ancestors)
		}

		ancestors.delete(value)
	}

	const walkProperty = (path, holder, key, depth, ancestors, shallow = false) => {
		const desc = Object.getOwnPropertyDescriptor(holder, key)
		if (!desc) return
		if (desc.get || desc.set) return set(path, 'accessor')
		// prototype members: record kind only, never recurse into shared default instances
		if (shallow) {
			const v = desc.value
			const prim = describePrimitive(v)
			if (v === null) return set(path, 'null')
			if (prim !== null) return set(path, prim)
			return set(path, typeof v === 'function' ? 'function' : 'object:opaque')
		}

		walk(path, desc.value, depth, ancestors)
	}

	const url = pathToFileURL(moduleFile).href
	let ns
	try {
		ns = await import(url)
	} catch (err) {
		out({
			ok: false,
			error: String(err?.stack || err)
				.split('\n')
				.slice(0, 6)
				.join('\n')
		})
		return
	}

	// Imported only AFTER the target, so the target's own load order is untouched. Lets every
	// re-export of the (huge) protobuf namespace collapse to a reference.
	if (protoFile !== '-') {
		try {
			protoRef = (await import(pathToFileURL(protoFile).href)).proto
		} catch {
			protoRef = undefined
		}
	}

	for (const key of Object.keys(ns).sort()) {
		let value
		try {
			value = ns[key]
		} catch (err) {
			set(key, `binding-error:${err?.name}`)
			continue
		}

		walk(key, value, 0, new Set())
	}

	out({ ok: true, truncated, entries })
}

run()
	.catch(err => out({ ok: false, error: String(err?.stack || err) }))
	.finally(() => process.exit(0))
