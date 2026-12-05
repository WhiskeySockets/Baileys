// Reads data out of WhatsApp Web modules without running them.
//
// A WA Web module is `__d("Name", [deps], function (t, n, r, o, a, i, l) { ... }, flags)`. The data
// this package extracts (dictionaries, AB prop tables, WAM definitions, Relay operations) are object
// and array literals inside those factories. This file turns the AST of a factory into plain values:
// literals, objects, arrays, local variables, calls to other modules (`o("X")`) as references, and
// immediately invoked functions that only declare variables and return a value. Anything else
// (function bodies, arithmetic, runtime calls) becomes UNKNOWN. Downloaded code is parsed, never
// evaluated.

import { parse } from 'acorn'
import { simple } from 'acorn-walk'

export const UNKNOWN = Symbol('unknown')
export const FUNCTION = Symbol('function')

/** A value that comes from another module: `o("WAWebFoo").BAR` is `{ module: 'WAWebFoo', path: ['BAR'] }`. */
export class ModuleRef {
	constructor(module, path = []) {
		this.module = module
		this.path = path
	}

	get(key) {
		return new ModuleRef(this.module, [...this.path, key])
	}

	toString() {
		return [this.module, ...this.path].join('.')
	}
}

/** The result of calling a module function, such as `defineEvents({...})`. */
export class CallResult {
	constructor(callee, args) {
		this.callee = callee
		this.args = args
	}
}

const isDefine = node =>
	node.type === 'CallExpression' &&
	node.callee.type === 'Identifier' &&
	node.callee.name === '__d' &&
	node.arguments[0]?.type === 'Literal' &&
	typeof node.arguments[0].value === 'string'

/** Finds every `__d(...)` in `text`. Returns name -> { name, deps, factory } (AST nodes). */
export const findModules = text => {
	const ast = parse(text, { ecmaVersion: 'latest' })
	const modules = new Map()
	simple(ast, {
		CallExpression(node) {
			if (!isDefine(node)) return
			const [nameNode, depsNode, factory] = node.arguments
			if (!factory || (factory.type !== 'FunctionExpression' && factory.type !== 'ArrowFunctionExpression')) return
			const deps = depsNode?.type === 'ArrayExpression' ? depsNode.elements.map(e => e?.value) : []
			modules.set(nameNode.value, { name: nameNode.value, deps, factory })
		}
	})
	return modules
}

class Scope {
	constructor(parent) {
		this.parent = parent
		this.vars = new Map()
	}

	has(name) {
		return this.vars.has(name) || !!this.parent?.has(name)
	}

	get(name) {
		if (this.vars.has(name)) return this.vars.get(name)
		return this.parent ? this.parent.get(name) : UNKNOWN
	}

	set(name, value) {
		// Assignment to a declared variable updates the scope that declared it.
		let scope = this
		while (scope && !scope.vars.has(name)) scope = scope.parent
		;(scope ?? this).vars.set(name, value)
	}

	declare(name, value) {
		this.vars.set(name, value)
	}
}

const propertyKey = (prop, scope, ctx) => {
	if (!prop.computed) {
		if (prop.key.type === 'Identifier') return prop.key.name
		if (prop.key.type === 'Literal') return String(prop.key.value)
	}

	const key = evaluate(prop.key, scope, ctx)
	return typeof key === 'string' || typeof key === 'number' ? String(key) : UNKNOWN
}

const member = (object, key) => {
	if (object instanceof ModuleRef) return object.get(key)
	if (object && typeof object === 'object' && Object.hasOwn(object, key)) return object[key]
	return UNKNOWN
}

/** Evaluates an expression to a plain value, a ModuleRef, a CallResult, UNKNOWN or FUNCTION. */
export const evaluate = (node, scope, ctx) => {
	switch (node.type) {
		case 'Literal':
			return node.regex ? UNKNOWN : node.value
		case 'TemplateLiteral':
			return node.expressions.length ? UNKNOWN : node.quasis.map(q => q.value.cooked).join('')
		case 'Identifier':
			if (node.name === 'undefined') return undefined
			return scope.get(node.name)
		case 'UnaryExpression': {
			if (node.operator === 'void') return undefined
			const value = evaluate(node.argument, scope, ctx)
			if (typeof value === 'symbol' || value instanceof ModuleRef || value instanceof CallResult) return UNKNOWN
			if (node.operator === '!') return !value
			if (node.operator === '-' && typeof value === 'number') return -value
			if (node.operator === '+' && typeof value === 'number') return value
			return UNKNOWN
		}
		case 'ArrayExpression':
			return node.elements.map(e => (e === null ? undefined : e.type === 'SpreadElement' ? UNKNOWN : evaluate(e, scope, ctx)))
		case 'ObjectExpression': {
			const out = {}
			for (const prop of node.properties) {
				if (prop.type !== 'Property' || prop.kind !== 'init') continue
				const key = propertyKey(prop, scope, ctx)
				if (key === UNKNOWN) continue
				out[key] = evaluate(prop.value, scope, ctx)
			}
			return out
		}
		case 'FunctionExpression':
		case 'ArrowFunctionExpression':
			return FUNCTION
		case 'SequenceExpression': {
			let last = UNKNOWN
			for (const e of node.expressions) last = evaluate(e, scope, ctx)
			return last
		}
		case 'AssignmentExpression': {
			const value = evaluate(node.right, scope, ctx)
			if (node.operator !== '=') return UNKNOWN
			if (node.left.type === 'Identifier') scope.set(node.left.name, value)
			else if (node.left.type === 'MemberExpression') assignMember(node.left, value, scope, ctx)
			return value
		}
		case 'MemberExpression': {
			const object = evaluate(node.object, scope, ctx)
			const key = node.computed ? evaluate(node.property, scope, ctx) : node.property.name
			if (typeof key !== 'string' && typeof key !== 'number') return UNKNOWN
			return member(object, String(key))
		}
		case 'CallExpression':
			return evaluateCall(node, scope, ctx)
		default:
			return UNKNOWN
	}
}

const evaluateCall = (node, scope, ctx) => {
	const { callee } = node
	// `o("WAWebFoo")`, `r("WAWebFoo")`, `n("WAWebFoo")`: a reference to another module.
	if (
		callee.type === 'Identifier' &&
		ctx.requireNames.has(callee.name) &&
		!scope.has(callee.name) &&
		node.arguments[0]?.type === 'Literal'
	) {
		return new ModuleRef(String(node.arguments[0].value))
	}

	// Object.freeze(x) is x.
	if (
		callee.type === 'MemberExpression' &&
		callee.object.type === 'Identifier' &&
		callee.object.name === 'Object' &&
		!callee.computed &&
		callee.property.name === 'freeze'
	) {
		return node.arguments[0] ? evaluate(node.arguments[0], scope, ctx) : UNKNOWN
	}

	// An immediately invoked function that builds a value from local variables (Relay operations).
	if (
		(callee.type === 'FunctionExpression' || callee.type === 'ArrowFunctionExpression') &&
		node.arguments.length === 0
	) {
		if (callee.body.type !== 'BlockStatement') return evaluate(callee.body, new Scope(scope), ctx)
		return runBody(callee.body.body, new Scope(scope), ctx).returned
	}

	const target = evaluate(callee, scope, ctx)
	if (target instanceof ModuleRef) {
		return new CallResult(target.toString(), node.arguments.map(a => evaluate(a, scope, ctx)))
	}

	return UNKNOWN
}

const assignMember = (left, value, scope, ctx) => {
	// Exports: `i.NAME = v`, `l.NAME = v` and `a.exports = v`.
	if (left.object.type === 'Identifier' && !left.computed) {
		const name = left.object.name
		if (ctx.exportNames.has(name) && !scope.has(name)) {
			ctx.exports[left.property.name] = value
			return
		}

		if (name === ctx.moduleName && !scope.has(name) && left.property.name === 'exports') {
			ctx.exports.default = value
			return
		}
	}

	const object = evaluate(left.object, scope, ctx)
	const key = left.computed ? evaluate(left.property, scope, ctx) : left.property.name
	if (object && typeof object === 'object' && !(object instanceof ModuleRef) && typeof key === 'string') {
		object[key] = value
	}
}

const runBody = (statements, scope, ctx) => {
	// Function declarations are hoisted.
	for (const s of statements) {
		if (s.type === 'FunctionDeclaration' && s.id) scope.declare(s.id.name, FUNCTION)
	}

	for (const s of statements) {
		switch (s.type) {
			case 'VariableDeclaration':
				for (const d of s.declarations) {
					if (d.id.type !== 'Identifier') continue
					if (!scope.vars.has(d.id.name)) scope.declare(d.id.name, undefined)
					if (d.init) scope.set(d.id.name, evaluate(d.init, scope, ctx))
				}
				break
			case 'ExpressionStatement':
				evaluate(s.expression, scope, ctx)
				break
			case 'ReturnStatement':
				return { returned: s.argument ? evaluate(s.argument, scope, ctx) : undefined }
			default:
				break
		}
	}

	return { returned: undefined }
}

/**
 * Evaluates a module factory and returns its exports. Factories take
 * `(global, require, requireDefault, importNamespace, module, exports, esExports)`; the minifier
 * renames them, so their roles come from their position.
 */
export const evaluateModule = mod => {
	const params = mod.factory.params.map(p => (p.type === 'Identifier' ? p.name : undefined))
	const ctx = {
		requireNames: new Set(params.slice(1, 4).filter(Boolean)),
		moduleName: params[4],
		exportNames: new Set([params[5], params[6]].filter(Boolean)),
		exports: {}
	}
	const scope = new Scope()
	const body = mod.factory.body.type === 'BlockStatement' ? mod.factory.body.body : []
	runBody(body, scope, ctx)
	return { exports: ctx.exports, scope }
}

/** Every CallResult reachable from `value`, depth first. */
export const collectCalls = (value, seen = new Set()) => {
	if (!value || typeof value !== 'object' || seen.has(value)) return []
	seen.add(value)
	if (value instanceof CallResult) return [value, ...value.args.flatMap(a => collectCalls(a, seen))]
	if (value instanceof ModuleRef) return []
	return Object.values(value).flatMap(v => collectCalls(v, seen))
}

/** True when `value` holds no UNKNOWN anywhere. */
export const isKnown = value => {
	if (value === UNKNOWN) return false
	if (Array.isArray(value)) return value.every(isKnown)
	if (value && typeof value === 'object' && !(value instanceof ModuleRef) && !(value instanceof CallResult)) {
		return Object.values(value).every(isKnown)
	}

	return true
}
