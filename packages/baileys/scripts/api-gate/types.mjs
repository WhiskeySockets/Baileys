// Type-level surface check.
//
// 1. Enumerate, with the TypeScript compiler API, every export of every .d.ts module the
//    baseline shipped (recursing into namespaces such as `proto`).
// 2. Generate a consumer file (`consumer.mts`) that imports each module twice — from the
//    baseline (`baileys-old/...`) and from the candidate (`baileys/...`, the same specifier a
//    user writes) — and states, line by line, what must still hold.
// 3. Type-check it once and map every diagnostic back to the line (= check) it came from.
//    `Exclude<keyof Old, keyof New>` probes are evaluated with the checker directly.

import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'

const IDENT = /^[A-Za-z_$][\w$]*$/

// Assignability failures whose only cause is that the two copies of a class are distinct
// declarations (private/protected members are compared nominally). Not a consumer-visible
// break by itself; the key-removal probe still covers such classes.
const NOMINAL_NOISE = [
	/separate declarations of a private property/,
	/Property '.*' is protected but type '.*' is not a class derived from/,
	/Property '.*' is private in type/,
	/Types have separate declarations of a private property/
]

// Copy a package's declarations with every private/protected/#private class member removed.
//
// Two copies of a class with private members are never assignable to each other (TypeScript
// compares private members nominally), so any type that merely *mentions* such a class (the
// socket config mentions LIDMappingStore, for instance) would fail to compare. Consumers cannot
// use those members anyway, so dropping them makes classes compare by their public shape.
// Returns the removed members as `Class#member`.
export const stripNonPublic = ({ ts, pkgDir, outDir }) => {
	const removed = new Set()
	rmSync(outDir, { recursive: true, force: true })
	const walk = dir => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = join(dir, entry.name)
			if (entry.isDirectory()) {
				if (entry.name !== 'node_modules') walk(full)
				continue
			}

			const rel = relative(pkgDir, full)
			const dst = join(outDir, rel)
			if (rel === 'package.json') {
				mkdirSync(dirname(dst), { recursive: true })
				copyFileSync(full, dst)
				continue
			}

			if (!entry.name.endsWith('.d.ts')) continue
			mkdirSync(dirname(dst), { recursive: true })
			const text = readFileSync(full, 'utf8')
			const sf = ts.createSourceFile(full, text, ts.ScriptTarget.Latest, true)
			const cuts = []
			const visit = node => {
				if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
					for (const member of node.members) {
						const flags = ts.getCombinedModifierFlags(member) & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)
						const hidden = flags !== 0 || (member.name && ts.isPrivateIdentifier(member.name))
						if (hidden) {
							cuts.push([member.getFullStart(), member.getEnd()])
							if (node.name && member.name) removed.add(`${node.name.text}#${member.name.getText(sf)}`)
						}
					}
				}

				ts.forEachChild(node, visit)
			}

			visit(sf)
			let out = text
			for (const [start, end] of cuts.sort((a, b) => b[0] - a[0])) out = out.slice(0, start) + out.slice(end)
			writeFileSync(dst, out)
		}
	}

	walk(pkgDir)
	// the stripped copy resolves its dependencies from the original install
	symlinkSync(join(pkgDir, '..'), join(outDir, 'node_modules'), 'dir')
	return removed
}

const propAccess = name => (IDENT.test(name) ? `.${name}` : `[${JSON.stringify(name)}]`)
const indexAccess = name => `[${JSON.stringify(name)}]`

export const checkTypes = ({ ts, baselinePkgDir, candidatePkgDir, baselineDtsModules, workDir, config, log }) => {
	const started = Date.now()
	const projectDir = join(workDir, 'types')
	rmSync(projectDir, { recursive: true, force: true })
	mkdirSync(join(projectDir, 'node_modules'), { recursive: true })
	writeFileSync(
		join(projectDir, 'package.json'),
		JSON.stringify({ name: 'api-gate-consumer', private: true, type: 'module' })
	)
	const strippedNew = join(workDir, 'types-dts', 'candidate')
	const strippedOld = join(workDir, 'types-dts', 'baseline')
	stripNonPublic({ ts, pkgDir: candidatePkgDir, outDir: strippedNew })
	stripNonPublic({ ts, pkgDir: baselinePkgDir, outDir: strippedOld })
	symlinkSync(strippedNew, join(projectDir, 'node_modules', 'baileys'), 'dir')
	symlinkSync(strippedOld, join(projectDir, 'node_modules', 'baileys-old'), 'dir')

	const compilerOptions = {
		target: ts.ScriptTarget.ES2022,
		module: ts.ModuleKind.NodeNext,
		moduleResolution: ts.ModuleResolutionKind.NodeNext,
		strict: true,
		skipLibCheck: true,
		noEmit: true,
		types: ['node'],
		typeRoots: [join(candidatePkgDir, '..', '@types')]
	}

	// ---- 1. enumerate the baseline surface --------------------------------------------------
	const baseFiles = baselineDtsModules.map(m => join(strippedOld, m.dts))
	const baseProgram = ts.createProgram(baseFiles, compilerOptions)
	const baseChecker = baseProgram.getTypeChecker()

	const entries = [] // { mod, path: string[], symbol }
	const resolve = s => (s.flags & ts.SymbolFlags.Alias ? baseChecker.getAliasedSymbol(s) : s)

	const visitNamespace = (modIdx, prefix, nsSymbol, seen) => {
		for (const child of baseChecker.getExportsOfModule(nsSymbol)) {
			const target = resolve(child)
			const path = [...prefix, child.escapedName.toString()]
			entries.push({ mod: modIdx, path, symbol: target })
			if (target.flags & (ts.SymbolFlags.ValueModule | ts.SymbolFlags.NamespaceModule) && !seen.has(target)) {
				seen.add(target)
				visitNamespace(modIdx, path, target, seen)
				seen.delete(target)
			}
		}
	}

	baselineDtsModules.forEach((m, idx) => {
		const sf = baseProgram.getSourceFile(join(strippedOld, m.dts))
		const modSym = sf && baseChecker.getSymbolAtLocation(sf)
		if (!modSym) return
		visitNamespace(idx, [], modSym, new Set())
	})

	// ---- 2. generate the consumer -----------------------------------------------------------
	const lines = []
	const checks = new Map() // line number (0-based) -> check
	const probes = [] // { alias, check }

	const emit = (text, check) => {
		if (check) checks.set(lines.length, check)
		lines.push(text)
	}

	baselineDtsModules.forEach((m, idx) => {
		// an unresolvable baseline module is a problem of the gate setup, not of the candidate
		emit(`import type * as O${idx} from '${m.oldSpecifier}'`, {
			kind: 'baseline-module-unresolved',
			id: `${m.js}`,
			module: m.js,
			severity: 'info'
		})
		emit(`import type * as N${idx} from '${m.newSpecifier}'`, {
			kind: 'module-missing',
			id: `${m.js}`,
			module: m.js,
			severity: 'breaking'
		})
	})
	emit('')

	const typeArgsFor = symbol => {
		const decl = symbol.declarations?.find(
			d => ts.isInterfaceDeclaration(d) || ts.isTypeAliasDeclaration(d) || ts.isClassDeclaration(d)
		)
		const n = decl?.typeParameters?.length ?? 0
		return n ? `<${Array(n).fill('any').join(', ')}>` : ''
	}

	const isObjectLike = type => {
		if (type.flags & ts.TypeFlags.Object) return true
		if (type.flags & ts.TypeFlags.Intersection) return type.types.every(isObjectLike)
		return false
	}

	const originKey = symbol => {
		const d = symbol.declarations?.[0]
		return d ? `${d.getSourceFile().fileName}:${d.pos}:${symbol.escapedName}` : null
	}

	const inputTypes = new Set(config.inputTypes ?? [])
	const outputTypes = new Set(config.outputTypes ?? [])
	const deepChecked = new Set()
	let n = 0

	// Root module (index 0) first so that deep checks are attributed to the public entry point.
	const ordered = [...entries.filter(e => e.mod === 0), ...entries.filter(e => e.mod !== 0)]

	for (const { mod, path, symbol } of ordered) {
		const m = baselineDtsModules[mod]
		const access = path.map(propAccess).join('')
		const name = path.join('.')
		const id = `${m.js}:${name}`
		const f = symbol.flags
		const isValue = !!(f & ts.SymbolFlags.Value)
		const isType = !!(f & ts.SymbolFlags.Type)
		const isNamespaceOnly = !isValue && !isType
		// a namespace object itself is not compared as a whole; its members are
		const isPlainValue = !!(
			f &
			(ts.SymbolFlags.Variable | ts.SymbolFlags.Function | ts.SymbolFlags.Class | ts.SymbolFlags.Enum)
		)
		const targs = typeArgsFor(symbol)
		const base = { module: m.js, name }

		if (isNamespaceOnly) continue // members are enumerated individually

		if (isValue) {
			emit(`type __ev${n} = typeof N${mod}${access}`, {
				...base,
				kind: 'value-removed',
				id,
				severity: 'breaking'
			})
		}

		if (isType) {
			emit(`type __et${n} = N${mod}${access}${targs}`, { ...base, kind: 'type-removed', id, severity: 'breaking' })
		}

		const key = originKey(symbol)
		const doDeep = key && !deepChecked.has(key)
		if (doDeep) deepChecked.add(key)

		if (doDeep) {
			const O = `O${mod}${access}`
			const N = `N${mod}${access}`

			// values: whatever the old export could be used as, the new one must still be usable as
			if (isPlainValue) {
				emit(`declare const __nv${n}: typeof ${N}; const __cv${n}: typeof ${O} = __nv${n}`, {
					...base,
					kind: 'value-incompatible',
					id,
					severity: 'breaking'
				})
				const vt = baseChecker.getTypeOfSymbol(symbol)
				const plainFunction = vt.getCallSignatures().length > 0 && baseChecker.getPropertiesOfType(vt).length === 0
				if (
					isObjectLike(vt) &&
					!plainFunction &&
					!(f & (ts.SymbolFlags.Function | ts.SymbolFlags.Method | ts.SymbolFlags.Enum))
				) {
					const alias = `__kv${n}`
					emit(`type ${alias} = Exclude<keyof typeof ${O}, keyof typeof ${N}>`, {
						...base,
						kind: 'value-removed',
						id,
						severity: 'breaking'
					})
					probes.push({ alias, check: { ...base, kind: 'value-members-removed', id, severity: 'breaking' } })
				}
			}

			if (isType && !(f & ts.SymbolFlags.Enum)) {
				const T = baseChecker.getDeclaredTypeOfSymbol(symbol)
				if (isObjectLike(T)) {
					const alias = `__kt${n}`
					emit(`type ${alias} = Exclude<keyof ${O}${targs}, keyof ${N}${targs}>`, {
						...base,
						kind: 'type-removed',
						id,
						severity: 'breaking'
					})
					probes.push({ alias, check: { ...base, kind: 'type-members-removed', id, severity: 'breaking' } })
				}

				const isInput = inputTypes.has(name)
				const isOutput = outputTypes.has(name)
				// Old -> New fails: values typed with the old type are rejected (matters for inputs).
				// New -> Old fails: values of the new type break code written against the old one
				// (matters for outputs). Unknown direction = warning; designated types are hard.
				if (!isOutput) {
					emit(`declare const __o${n}: ${O}${targs}; const __on${n}: ${N}${targs} = __o${n}`, {
						...base,
						kind: 'type-old-not-assignable-to-new',
						id,
						severity: isInput ? 'breaking' : 'warning'
					})
				}

				if (!isInput) {
					emit(`declare const __n${n}: ${N}${targs}; const __no${n}: ${O}${targs} = __n${n}`, {
						...base,
						kind: 'type-new-not-assignable-to-old',
						id,
						severity: isOutput ? 'breaking' : 'warning'
					})
				}

				// per-member detail for the types that matter most to consumers
				if ((isInput || isOutput) && isObjectLike(T)) {
					for (const prop of baseChecker.getPropertiesOfType(T)) {
						const p = prop.escapedName.toString()
						const pid = `${id}${indexAccess(p)}`
						if (isInput) {
							emit(
								`declare const __pi${n}_${lines.length}: ${O}${targs}${indexAccess(p)}; const __pin${n}_${lines.length}: ${N}${targs}${indexAccess(p)} = __pi${n}_${lines.length}`,
								{
									...base,
									name: `${name}${indexAccess(p)}`,
									kind: 'input-member-narrowed',
									id: pid,
									severity: 'breaking'
								}
							)
						}

						if (isOutput) {
							emit(
								`declare const __po${n}_${lines.length}: ${N}${targs}${indexAccess(p)}; const __pon${n}_${lines.length}: ${O}${targs}${indexAccess(p)} = __po${n}_${lines.length}`,
								{
									...base,
									name: `${name}${indexAccess(p)}`,
									kind: 'output-member-changed',
									id: pid,
									severity: 'breaking'
								}
							)
						}
					}
				}
			}

			if (f & ts.SymbolFlags.Enum) {
				const alias = `__ke${n}`
				emit(`type ${alias} = Exclude<keyof typeof ${O}, keyof typeof ${N}>`, {
					...base,
					kind: 'value-removed',
					id,
					severity: 'breaking'
				})
				probes.push({ alias, check: { ...base, kind: 'enum-members-removed', id, severity: 'breaking' } })
			}
		}

		n++
	}

	emit('export {}')
	const consumerPath = join(projectDir, 'consumer.mts')
	writeFileSync(consumerPath, lines.join('\n') + '\n')
	log(`  types: ${entries.length} baseline exports, ${checks.size} checks + ${probes.length} probes in ${consumerPath}`)

	// ---- 3. type-check ----------------------------------------------------------------------
	const program = ts.createProgram([consumerPath], compilerOptions)
	const checker = program.getTypeChecker()
	const sf = program.getSourceFile(consumerPath)
	const diags = [...program.getSyntacticDiagnostics(sf), ...program.getSemanticDiagnostics(sf)]
	const globalDiags = program.getGlobalDiagnostics()

	const findings = []
	const byLine = new Map()
	for (const d of diags) {
		const { line } = sf.getLineAndCharacterOfPosition(d.start ?? 0)
		const msg = ts.flattenDiagnosticMessageText(d.messageText, '\n')
		if (!byLine.has(line)) byLine.set(line, [])
		byLine.get(line).push(`TS${d.code}: ${msg}`)
	}

	const unmapped = []
	const seenIds = new Set()
	for (const [line, msgs] of byLine) {
		const check = checks.get(line)
		if (!check) {
			unmapped.push(`consumer.mts:${line + 1}: ${msgs.join(' | ')}`)
			continue
		}

		const detail = msgs.join('\n').split('\n').slice(0, 12).join('\n')
		let { severity, kind } = check
		if (
			kind.startsWith('type-') ||
			kind === 'value-incompatible' ||
			kind.endsWith('-changed') ||
			kind.endsWith('-narrowed')
		) {
			if (NOMINAL_NOISE.some(re => re.test(detail))) {
				severity = 'info'
				kind = `${kind}(nominal)`
			}
		}

		const dedupeKey = `${kind}|${check.id}`
		if (seenIds.has(dedupeKey)) continue
		seenIds.add(dedupeKey)
		findings.push({ check: 'types', kind, id: check.id, severity, message: detail, line: line + 1 })
	}

	for (const { alias, check } of probes) {
		const decl = sf.statements.find(s => ts.isTypeAliasDeclaration(s) && s.name.text === alias)
		const t = checker.getTypeAtLocation(decl.name)
		if (t.flags & ts.TypeFlags.Never) continue
		if (t.flags & ts.TypeFlags.Any) continue // unresolved on one side; reported by existence checks
		const parts = t.isUnion() ? t.types : [t]
		const keys = parts.map(p => checker.typeToString(p))
		findings.push({ check: 'types', ...check, message: `removed: ${keys.join(', ')}` })
	}

	const stats = {
		baselineExports: entries.length,
		checks: checks.size,
		probes: probes.length,
		ms: Date.now() - started,
		unmappedDiagnostics: unmapped.slice(0, 50),
		globalDiagnostics: globalDiags.map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n')).slice(0, 20)
	}
	return { findings, stats, consumerPath }
}
