// Reports how much of the public API has doc comments.
//
//   node scripts/docs-coverage.mjs              summary
//   node scripts/docs-coverage.mjs --missing    every undocumented name
//   node scripts/docs-coverage.mjs --json FILE  machine-readable report
//   node scripts/docs-coverage.mjs --max-missing N   fail unless exactly N names have no comment
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const config = ts.getParsedCommandLineOfConfigFile(
	path.join(root, 'tsconfig.json'),
	{},
	{
		...ts.sys,
		onUnRecoverableConfigFileDiagnostic: d => {
			throw new Error(ts.flattenDiagnosticMessageText(d.messageText, '\n'))
		}
	}
)
const entry = path.join(root, 'src/index.ts')
const program = ts.createProgram([entry], { ...config.options, noEmit: true })
const checker = program.getTypeChecker()
const inPackage = node => {
	const file = node.getSourceFile().fileName
	return file.startsWith(path.join(root, 'src'))
}
const doc = symbol => ts.displayPartsToString(symbol.getDocumentationComment(checker)).trim()
const tags = (symbol, name) => symbol.getJsDocTags(checker).filter(t => t.name === name)

/** comments start with a capital letter, unless the first word is a name such as `messageId` */
const startsLowercase = text => /^[a-z]+(?:[-'’/][a-z]+)*(?:[\s,.;!?)—–]|:(?!\/\/)|$)/.test(text)

const items = []
const add = (kind, name, documented, node) => {
	const source = node.getSourceFile()
	items.push({
		kind,
		name,
		documented: !!documented,
		lowercase: !['parameter', 'return'].includes(kind) && typeof documented === 'string' && startsLowercase(documented),
		file: path.relative(root, source.fileName),
		line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1
	})
}
const isInternal = symbol => tags(symbol, 'internal').length > 0

function visitCallable(name, symbol, signature, node) {
	const params = new Map(
		tags(symbol, 'param').map(t => {
			const text = ts.displayPartsToString(t.text)
			const [first, ...rest] = text.split(/\s+/)
			return [first, rest.join(' ').replace(/^-\s*/, '')]
		})
	)
	const named = new Set(signature.getParameters().map(p => p.name))
	// tags that name no parameter, in order: they belong to the destructured ones, which have no name
	const unnamed = [...params.entries()].filter(([tag]) => !tag.includes('.') && !named.has(tag))
	signature.getParameters().forEach(p => {
		const own = p.valueDeclaration && doc(p)
		const destructured =
			p.valueDeclaration && ts.isParameter(p.valueDeclaration) && !ts.isIdentifier(p.valueDeclaration.name)
		const [tagName, text] = (destructured && unnamed.shift()) || [p.name, params.get(p.name)]
		add('parameter', `${name}(${destructured ? tagName : p.name})`, own || text, p.valueDeclaration ?? node)
	})
	const returned = checker.typeToString(signature.getReturnType())
	if (!/^(void|Promise<void>|never|undefined)$/.test(returned)) {
		add(
			'return',
			`${name}() => …`,
			[...tags(symbol, 'returns'), ...tags(symbol, 'return')].some(t => ts.displayPartsToString(t.text).trim()),
			node
		)
	}
}

/** `type: 'reply'` in one form of a union only says which form it is */
const isTag = type => !!(type.flags & ts.TypeFlags.Literal) && !(type.flags & ts.TypeFlags.Union)

const seen = new Set()
function visitMembers(owner, type, inUnion = false) {
	for (const member of type.getProperties()) {
		const node = member.valueDeclaration ?? member.declarations?.[0]
		if (!node || !inPackage(node) || seen.has(node) || isInternal(member)) continue
		if (ts.getCombinedModifierFlags(node) & ts.ModifierFlags.NonPublicAccessibilityModifier) continue
		if (node.name && ts.isPrivateIdentifier(node.name)) continue
		seen.add(node)
		const name = `${owner}.${member.name}`
		const memberType = checker.getTypeOfSymbolAtLocation(member, node)
		if (inUnion && isTag(memberType)) continue
		const [signature] = memberType.getCallSignatures()
		const method = signature && !(member.flags & ts.SymbolFlags.Optional)
		// the socket's methods live in the WASocket* types and are documented like functions
		const onSocket = owner.startsWith('WASocket')
		add(onSocket ? 'socket' : 'member', name, doc(member), node)
		if (onSocket && method) visitCallable(name, member, signature, node)
		else if (!signature && node.type) visitInline(name, node.type)
	}
}

/** the fields of an object type written in place, such as `{ patch: boolean }` or `{ id: string }[]` */
function visitInline(owner, node) {
	if (ts.isTypeLiteralNode(node)) visitMembers(owner, checker.getTypeFromTypeNode(node))
	else if (ts.isUnionTypeNode(node)) {
		for (const part of node.types) {
			if (ts.isTypeLiteralNode(part)) visitMembers(owner, checker.getTypeFromTypeNode(part), true)
			else visitInline(owner, part)
		}
	} else if (ts.isArrayTypeNode(node)) visitInline(owner, node.elementType)
	else if (ts.isParenthesizedTypeNode(node)) visitInline(owner, node.type)
}

const moduleSymbol = checker.getSymbolAtLocation(program.getSourceFile(entry))
for (let symbol of checker.getExportsOfModule(moduleSymbol)) {
	const exportedName = symbol.name
	if (exportedName === 'default') continue
	if (symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol)
	const node = symbol.valueDeclaration ?? symbol.declarations?.[0]
	if (!node || !inPackage(node) || isInternal(symbol)) continue
	const callable = symbol.valueDeclaration && checker.getTypeOfSymbolAtLocation(symbol, node).getCallSignatures()[0]
	add(callable ? 'function' : symbol.flags & ts.SymbolFlags.Value ? 'value' : 'type', exportedName, doc(symbol), node)
	if (callable) visitCallable(exportedName, symbol, callable, node)
	if (symbol.flags & (ts.SymbolFlags.Type | ts.SymbolFlags.Enum)) {
		const type = checker.getDeclaredTypeOfSymbol(symbol)
		if (type.isUnion()) {
			for (const part of type.types)
				if (part.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection)) visitMembers(exportedName, part, true)
		} else if (type.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection)) visitMembers(exportedName, type)
	}
	if (symbol.flags & ts.SymbolFlags.Enum) {
		symbol.exports?.forEach(
			m =>
				m.valueDeclaration && !isInternal(m) && add('member', `${exportedName}.${m.name}`, doc(m), m.valueDeclaration)
		)
	}
}

const kinds = [...new Set(items.map(i => i.kind))]
for (const kind of [...kinds, 'total']) {
	const all = items.filter(i => kind === 'total' || i.kind === kind)
	const done = all.filter(i => i.documented).length
	console.log(
		`${kind.padEnd(10)} ${String(done).padStart(5)} / ${String(all.length).padEnd(5)} ${((done / all.length) * 100).toFixed(1)}%`
	)
}
if (process.argv.includes('--missing')) {
	for (const i of items) if (!i.documented) console.log(`${i.file}:${i.line} ${i.kind} ${i.name}`)
}
const lowercase = items.filter(i => i.lowercase)
for (const i of lowercase) console.log(`${i.file}:${i.line} ${i.name}: start the comment with a capital letter`)
const json = process.argv.indexOf('--json')
if (json > 0) writeFileSync(process.argv[json + 1], JSON.stringify(items, null, '\t'))
const limit = process.argv.indexOf('--max-missing')
if (limit > 0) {
	if (lowercase.length) process.exitCode = 1
	const max = Number(process.argv[limit + 1])
	const missing = items.filter(i => !i.documented).length
	if (missing > max) {
		console.error(`${missing} public names have no doc comment, and the limit is ${max}. List them with --missing.`)
		process.exitCode = 1
	} else if (missing < max) {
		console.error(`Only ${missing} are missing now: lower --max-missing in package.json from ${max}.`)
		process.exitCode = 1
	}
}
