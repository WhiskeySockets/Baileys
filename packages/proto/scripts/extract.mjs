#!/usr/bin/env node
// Extracts the WhatsApp protobuf schema from a WhatsApp Web client bundle and writes WAProto.proto.
//
// Derived from whatsmeow's proto extract. Instead of a hardcoded list of message names it reads
// every `internalSpec` in the modules listed in modules.json and prints them in a stable,
// sorted order so that revision-to-revision diffs stay small.
//
// Sources:
//   (default)            the live client: web.whatsapp.com/sw.js -> bootstrap script
//   --cellar <dir|rev>   a cellar bundle directory (or a revision under ~/.cellar/bundles)
//
// Output: --out <file> (default: ../WAProto.proto). Prints `revision=<n>` on the last line.

import { parse } from 'acorn'
import { ancestor, simple } from 'acorn-walk'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const pkgRoot = resolve(here, '..')

const { values: args } = parseArgs({
	options: {
		cellar: { type: 'string' },
		out: { type: 'string', default: join(pkgRoot, 'WAProto.proto') },
		modules: { type: 'string', default: join(here, 'modules.json') },
		// Report modules missing from the bundle instead of failing. Their types disappear from the
		// output, which `buf breaking` then reports; update.mjs turns that into a major version.
		'allow-missing': { type: 'boolean', default: false }
	}
})

const { modules: wantedModules } = JSON.parse(readFileSync(args.modules, 'utf8'))

const fetchText = async (url, headers) => {
	const response = await fetch(url, { headers })
	if (!response.ok) {
		throw new Error(`GET ${url} failed with status ${response.status}`)
	}

	return response.text()
}

const liveSource = async () => {
	const headers = {
		'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64; rv:100.0) Gecko/20100101 Firefox/100.0',
		'Sec-Fetch-Dest': 'script',
		'Sec-Fetch-Mode': 'no-cors',
		'Sec-Fetch-Site': 'same-origin',
		Referer: 'https://web.whatsapp.com/',
		Accept: '*/*',
		'Accept-Language': 'en-US,en;q=0.5'
	}
	const serviceWorker = await fetchText('https://web.whatsapp.com/sw.js', headers)
	const revision = serviceWorker.match(/client_revision\\":(\d+),/)?.[1]
	if (!revision) throw new Error('client_revision not found in sw.js')

	const scripts = serviceWorker.replaceAll('/*BTDS*/', '').match(/(?<=importScripts\(["'])(.*?)(?=["']\);)/g)
	if (!scripts?.length) throw new Error('bootstrap script URL not found in sw.js')
	const url = new URL(scripts[0].replaceAll('\\', '')).href
	console.error(`Found source JS URL: ${url}`)

	return { revision: Number(revision), source: url, text: await fetchText(url, headers) }
}

// cellar stores one pretty-printed `__d(...)` per file, so concatenating the wanted modules gives
// the same program shape as the live bootstrap script.
const cellarSource = spec => {
	const dir = /^\d+$/.test(spec) ? join(homedir(), '.cellar', 'bundles', `whatsapp-${spec}`) : resolve(spec)
	const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'))
	const revision = Number(manifest.bundle.match(/(\d+)$/)?.[1])
	if (!revision) throw new Error(`cannot read the revision from ${dir}/manifest.json`)

	const moduleDir = join(dir, 'modules')
	const files = new Set(readdirSync(moduleDir))
	const parts = []
	for (const name of wantedModules) {
		const file = `${name}.js`
		if (files.has(file)) parts.push(readFileSync(join(moduleDir, file), 'utf8'))
	}

	return { revision, source: `cellar:${manifest.bundle}`, text: parts.join('\n') }
}

const { revision, source, text } = args.cellar ? cellarSource(args.cellar) : await liveSource()
console.error(`Current version: 2.3000.${revision}`)

const addPrefix = (lines, prefix) => lines.map(line => prefix + line)

const extractAllExpressions = node => {
	const expressions = [node]
	const exp = node.expression
	if (exp) {
		expressions.push(exp)
	}

	if (node?.expression?.arguments?.length) {
		for (const arg of node.expression.arguments) {
			if (arg?.body?.body?.length) {
				for (const inner of arg.body.body) {
					expressions.push(...extractAllExpressions(inner))
				}
			}
		}
	}

	if (node?.body?.body?.length) {
		for (const inner of node.body.body) {
			if (inner.expression) {
				expressions.push(...extractAllExpressions(inner.expression))
			}
		}
	}

	if (node.expression?.expressions?.length) {
		for (const inner of node.expression.expressions) {
			expressions.push(...extractAllExpressions(inner))
		}
	}

	return expressions
}

// This one list of types is so long that it is split into two JavaScript declarations.
// The module finder below cannot handle it, so patch it here.
const patched = text.replaceAll('LimitSharing$Trigger', 'LimitSharing$TriggerType')
const program = parse(patched, { ecmaVersion: 'latest' }).body

const moduleName = m => m.expression.arguments[0].value
const specModules = program.filter(m =>
	extractAllExpressions(m).find(e => e?.left?.property?.name === 'internalSpec')
)

const found = new Set(specModules.map(moduleName))
const missing = wantedModules.filter(m => !found.has(m))
if (missing.length && args['allow-missing']) {
	console.warn(`modules listed in modules.json are not in ${source}: ${missing.join(', ')}`)
	console.log(`missing=${missing.join(',')}`)
} else if (missing.length) {
	throw new Error(
		`modules listed in modules.json are not in ${source}: ${missing.join(', ')}. ` +
			'The live bootstrap no longer ships every module, so extract from a cellar bundle. If the client ' +
			'dropped the module altogether, its types are gone: edit modules.json and treat it as a major version.'
	)
}

const unlisted = [...found].filter(m => !wantedModules.includes(m))
if (unlisted.length) {
	console.error(`Ignoring protobuf modules not listed in modules.json: ${unlisted.join(', ')}`)
}

// Order matters: names are flat, and a later module would overwrite an earlier one's message.
const modules = wantedModules.filter(name => found.has(name)).map(name => specModules.find(m => moduleName(m) === name))

const unspecName = name => (name.endsWith('Spec') ? name.slice(0, -4) : name)
const unnestName = name => name.split('$').slice(-1)[0]
const getNesting = name => name.split('$').slice(0, -1).join('$')
const rename = unspecName

// find aliases of cross references between the wanted modules
const modulesInfo = {}
const moduleIndentationMap = {}
/** Types that protobuf never packs */
const NEVER_PACKED = new Set(['message', 'string', 'bytes', 'map'])

for (const mod of modules) {
	const name = moduleName(mod)
	modulesInfo[name] = { crossRefs: [] }
	simple(mod, {
		AssignmentExpression(node) {
			if (
				node?.right?.type === 'CallExpression' &&
				node.right.arguments?.length === 1 &&
				node.right.arguments[0].type !== 'ObjectExpression'
			) {
				modulesInfo[name].crossRefs.push({ alias: node.left.name, module: node.right.arguments[0].value })
			}
		}
	})
}

// find all identifiers and, for enums, their array of values
for (const mod of modules) {
	const modInfo = modulesInfo[moduleName(mod)]

	const assignments = []
	simple(mod, {
		AssignmentExpression(node) {
			const left = node.left
			if (
				left.property?.name &&
				left.property.name !== 'internalSpec' &&
				left.property.name !== 'internalDefaults' &&
				left.property.name !== 'name'
			) {
				assignments.push(left)
			}
		}
	})

	const makeBlankIdent = a => {
		const key = rename(a?.property?.name)
		const indentation = getNesting(key)
		const value = { name: key }

		moduleIndentationMap[key] = moduleIndentationMap[key] || {}
		moduleIndentationMap[key].indentation = indentation

		if (indentation.length) {
			moduleIndentationMap[indentation] = moduleIndentationMap[indentation] || {}
			moduleIndentationMap[indentation].members = moduleIndentationMap[indentation].members || new Set()
			moduleIndentationMap[indentation].members.add(key)
		}

		return [key, value]
	}

	modInfo.identifiers = Object.fromEntries(assignments.map(makeBlankIdent).reverse())
	const enumAliases = {}
	// enums are defined directly, and both enums and messages get a one-letter alias
	ancestor(mod, {
		Property(node, _state, anc) {
			const fatherNode = anc[anc.length - 3]
			const fatherFather = anc[anc.length - 4]
			if (
				fatherNode?.type === 'AssignmentExpression' &&
				fatherNode?.left?.property?.name === 'internalSpec' &&
				fatherNode?.right?.properties.length
			) {
				const values = fatherNode.right.properties.map(p => ({ name: p.key.name, id: p.value.value }))
				enumAliases[fatherNode.left.name] = values
			} else if (node?.key?.name && fatherNode?.arguments?.length > 0) {
				const values = fatherNode.arguments[0]?.properties?.map(p => ({ name: p.key.name, id: p.value.value }))
				const nameAlias = fatherFather?.left?.name || fatherFather?.id?.name
				enumAliases[nameAlias] = values
			}
		}
	})
	simple(mod, {
		AssignmentExpression(node) {
			if (node.left.type === 'MemberExpression' && modInfo.identifiers?.[rename(node.left.property.name)]) {
				const ident = modInfo.identifiers[rename(node.left.property.name)]
				ident.alias = node.right.name
				ident.enumValues = enumAliases[ident.alias]
			}
		}
	})
}

// References to a type that no listed module defines. Printing such a member would give invalid
// protobuf (`optional enum name = 1`), so the extraction fails with the list instead.
const unresolved = []

// find the contents for all protobuf messages
for (const mod of modules) {
	const modInfo = modulesInfo[moduleName(mod)]
	const findByAliasInIdentifier = (obj, alias) => Object.values(obj).find(item => item.alias === alias)

	// message specifications are stored in an "internalSpec" attribute of the respective identifier alias
	simple(mod, {
		AssignmentExpression(node) {
			if (
				node.left.type !== 'MemberExpression' ||
				node.left.property.name !== 'internalSpec' ||
				node.right.type !== 'ObjectExpression'
			) {
				return
			}

			const targetIdent = Object.values(modInfo.identifiers).find(v => v.alias === node.left.object.name)
			if (!targetIdent) {
				console.warn(`found message specification for unknown identifier alias: ${node.left.object.name}`)
				return
			}

			const addUnresolved = reference =>
				unresolved.push({ module: moduleName(mod), type: targetIdent.name.split('$')[0], reference })

			// partition spec properties by normal members and constraints (like "__oneofs__")
			const constraints = []
			let members = []
			for (const p of node.right.properties) {
				p.key.name = p.key.type === 'Identifier' ? p.key.name : p.key.value
				const arr = p.key.name.slice(0, 2) === '__' ? constraints : members
				arr.push(p)
			}

			members = members.map(({ key: { name }, value: { elements } }) => {
				let type
				const flags = []
				const unwrapBinaryOr = n =>
					n.type === 'BinaryExpression' && n.operator === '|'
						? [].concat(unwrapBinaryOr(n.left), unwrapBinaryOr(n.right))
						: [n]

				// find type and flags
				for (const m of unwrapBinaryOr(elements[1])) {
					if (m.type !== 'MemberExpression' || m.object.type !== 'MemberExpression') continue
					if (m.object.property.name === 'TYPES') {
						type = m.property.name.toLowerCase()
						if (type === 'map' && elements[2]?.type === 'ArrayExpression') {
							const parts = elements[2].elements.map(element =>
								element?.property?.name
									? element.property.name.toLowerCase()
									: findByAliasInIdentifier(modInfo.identifiers, element.name).name
							)
							type = `map<${parts.join(', ')}>`
						}
					} else if (m.object.property.name === 'FLAGS') {
						flags.push(m.property.name.toLowerCase())
					}
				}

				// determine cross reference name from alias if this member has type "message" or "enum"
				// proto3 packs repeated numbers unless told otherwise. WhatsApp Web rejects the whole message when
				// a field it doesn't mark as packed arrives packed, so the choice is always written out.
				if (flags.includes('repeated') && !flags.includes('packed') && !NEVER_PACKED.has(type)) {
					flags.push('unpacked')
				}

				if (type === 'message' || type === 'enum') {
					const currLoc = ` from member '${name}' of message ${targetIdent.name}'`
					if (elements[2].type === 'Identifier') {
						type = Object.values(modInfo.identifiers).find(v => v.alias === elements[2].name)?.name
						if (!type) {
							addUnresolved(`alias '${elements[2].name}'${currLoc}`)
						}
					} else if (elements[2].type === 'MemberExpression') {
						// `o("Module.pb").Name` and `(x = o("Module.pb")).Name` name the module in place;
						// `x.Name` goes through an alias assigned earlier in the module.
						const object = elements[2].object
						const call = object.type === 'AssignmentExpression' ? object.right : object
						const inlineModule = call.type === 'CallExpression' ? call.arguments[0]?.value : undefined
						const crossRef = inlineModule
							? { module: inlineModule }
							: modInfo.crossRefs.find(r => r.alias === object.name)
						if (elements[1]?.property?.name === 'ENUM' && elements[2]?.property?.name?.includes('Type')) {
							type = rename(elements[2].property.name)
						} else if (elements[2]?.property?.name.includes('Spec')) {
							type = rename(elements[2].property.name)
						} else if (
							crossRef &&
							crossRef.module !== '$InternalEnum' &&
							modulesInfo[crossRef.module]?.identifiers[rename(elements[2].property.name)]
						) {
							type = rename(elements[2].property.name)
						} else {
							addUnresolved(`${elements[2].property.name} (${crossRef?.module ?? 'unknown module'})${currLoc}`)
						}
					}
				}

				return { name, id: elements[0].value, type, flags }
			})

			// resolve constraints for members
			for (const c of constraints) {
				if (c.key.name === '__oneofs__' && c.value.type === 'ObjectExpression') {
					const newOneOfs = c.value.properties.map(p => ({
						name: p.key.name,
						type: '__oneof__',
						members: p.value.elements.map(e => {
							const idx = members.findIndex(m => m.name === e.value)
							const member = members[idx]
							members.splice(idx, 1)
							return member
						})
					}))
					members.push(...newOneOfs)
				}
			}

			targetIdent.members = members
		}
	})
}

// A later module replaces an earlier module's type of the same name, so only the definition that is
// printed has to resolve.
const printedFrom = new Map(
	modules.flatMap(mod => Object.keys(modulesInfo[moduleName(mod)].identifiers).map(name => [name, moduleName(mod)]))
)
const failures = unresolved.filter(({ module, type }) => printedFrom.get(type) === module)
if (failures.length) {
	const list = failures.map(failure => failure.reference).join('\n  ')
	throw new Error(`cannot resolve these references, a module may be missing from modules.json:\n  ${list}`)
}

const decodedProtoMap = {}
const spaceIndent = ' '.repeat(4)
for (const mod of modules) {
	const modInfo = modulesInfo[moduleName(mod)]
	const identifiers = Object.values(modInfo.identifiers)

	const stringifyEnum = (ident, overrideName = null) =>
		[].concat(
			[`enum ${overrideName || ident.displayName || ident.name} {`],
			addPrefix(
				ident.enumValues.map(v => `${v.name} = ${v.id};`),
				spaceIndent
			),
			['}']
		)

	const stringifyMessageSpecMember = (info, completeFlags, parentName = undefined) => {
		if (info.type === '__oneof__') {
			return [].concat(
				[`oneof ${info.name} {`],
				addPrefix([].concat(...info.members.map(m => stringifyMessageSpecMember(m, false))), spaceIndent),
				['}']
			)
		}

		let flags = info.flags
		let packed = ''
		if (flags.includes('packed')) {
			flags = flags.filter(f => f !== 'packed')
			packed = ' [packed=true]'
		} else if (flags.includes('unpacked')) {
			flags = flags.filter(f => f !== 'unpacked')
			packed = ' [packed=false]'
		}

		// proto3 has no `required`. Such fields are written without a label (implicit presence),
		// which is how every published WAProto.proto has carried them. protobufjs would otherwise
		// throw on decode when one is missing, and the generated types would change.
		const required = flags.includes('required')
		flags = flags.filter(f => f !== 'required')
		if (completeFlags && !required && flags.length === 0 && !info.type.includes('map')) {
			flags = ['optional']
		}

		const indentation = moduleIndentationMap[info.type]?.indentation
		let typeName = unnestName(info.type)
		if (indentation !== parentName && indentation) {
			typeName = `${indentation.replaceAll('$', '.')}.${typeName}`
		}

		return [`${flags.join(' ') + (flags.length === 0 ? '' : ' ')}${typeName} ${info.name} = ${info.id}${packed};`]
	}

	const stringifyMessageSpec = ident => {
		const members = moduleIndentationMap[ident.name]?.members
		const result = []
		result.push(
			`message ${ident.displayName || ident.name} {`,
			...addPrefix([].concat(...ident.members.map(m => stringifyMessageSpecMember(m, true, ident.name))), spaceIndent)
		)

		if (members?.size) {
			for (const memberName of Array.from(members).sort()) {
				let entity = modInfo.identifiers[memberName]
				if (entity) {
					const displayName = entity.name.slice(ident.name.length + 1)
					entity = { ...entity, displayName }
					result.push(...addPrefix(getEntity(entity), spaceIndent))
				} else {
					console.error('missing nested entity ', memberName)
				}
			}
		}

		result.push('}')
		result.push('')

		return result
	}

	const getEntity = v => {
		if (v.members) return stringifyMessageSpec(v)
		if (v.enumValues?.length) return stringifyEnum(v)
		return ['// Unknown entity ' + v.name]
	}

	for (const value of identifiers) {
		if (printedFrom.get(value.name) !== moduleName(mod)) continue
		if (!moduleIndentationMap[value.name]?.indentation?.length) {
			decodedProtoMap[value.name] = getEntity(value).join('\n')
		}
	}
}

const sortedStr = Object.keys(decodedProtoMap)
	.sort()
	.map(d => decodedProtoMap[d])
	.join('\n')

const output = `syntax = "proto3";\npackage proto;\n\n/// WhatsApp Version: 2.3000.${revision}\n\n${sortedStr}`.replace(/[ \t]+$/gm, '')
if (!existsSync(dirname(resolve(args.out)))) throw new Error(`output directory for ${args.out} does not exist`)
writeFileSync(args.out, output)

console.error(`Extracted protobuf schema from ${source} to "${args.out}"`)
console.log(`revision=${revision}`)
