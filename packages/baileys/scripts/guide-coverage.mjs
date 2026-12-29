// Lists what the guides in docs/ don't mention: socket methods, socket options, events, and the
// options of sendMessage(). The generated API reference doesn't count as a guide.
//
//   node scripts/guide-coverage.mjs           list what is missing
//   node scripts/guide-coverage.mjs --check   fail when something is missing
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const docs = path.resolve(root, '../../docs')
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
const program = ts.createProgram([path.join(root, 'src/index.ts')], { ...config.options, noEmit: true })
const checker = program.getTypeChecker()
const exported = new Map(
	checker
		.getExportsOfModule(checker.getSymbolAtLocation(program.getSourceFile(path.join(root, 'src/index.ts'))))
		.map(s => [s.name, s.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(s) : s])
)

const isDeprecated = symbol => symbol.getJsDocTags(checker).some(t => t.name === 'deprecated' || t.name === 'internal')
const keysOf = typeName => {
	const type = checker.getDeclaredTypeOfSymbol(exported.get(typeName))
	const keys = new Map()
	for (const part of type.isUnion() ? type.types : [type]) {
		for (const property of part.getProperties()) {
			if (!isDeprecated(property)) keys.set(property.name, property)
		}
	}

	return [...keys.keys()].filter(key => !key.startsWith('_'))
}

const pages = (dir, skip = []) =>
	readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
		if (skip.includes(entry.name)) return []
		const full = path.join(dir, entry.name)
		if (entry.isDirectory()) return pages(full, skip)
		return entry.name.endsWith('.mdx') ? [readFileSync(full, 'utf8')] : []
	})
const notGuides = [
	'api-reference',
	'voip-reference',
	'core-reference',
	'libsignal-reference',
	'core',
	'libsignal',
	'release-notes',
	'migration',
	'node_modules'
]
const guides = {
	en: pages(docs, [...notGuides, 'pt-BR']).join('\n'),
	'pt-BR': pages(path.join(docs, 'pt-BR'), notGuides).join('\n')
}

const groups = [
	['socket methods', 'WASocket', name => new RegExp(`\\b${name}\\b`)],
	['socket options', 'SocketConfig', name => new RegExp(`\\b${name}\\b`)],
	['events', 'BaileysEventMap', name => new RegExp(`(?<![\\w.-])${name.replaceAll('.', '\\.')}(?![\\w-]|\\.\\w)`)],
	['message options', 'AnyMessageContent', name => new RegExp(`\\b${name}\\b`)],
	['send options', 'MiscMessageGenerationOptions', name => new RegExp(`\\b${name}\\b`)]
]

let missing = 0
for (const [label, type, pattern] of groups) {
	const names = keysOf(type)
	for (const [language, text] of Object.entries(guides)) {
		const absent = names.filter(name => !pattern(name).test(text))
		missing += absent.length
		console.log(
			`${label.padEnd(16)} ${language.padEnd(6)} ${names.length - absent.length} / ${names.length}${absent.length ? `  missing: ${absent.join(', ')}` : ''}`
		)
	}
}

if (process.argv.includes('--check') && missing) {
	console.error(`\nThe guides in docs/ don't mention ${missing} name(s). Add them in English and Brazilian Portuguese.`)
	process.exit(1)
}
