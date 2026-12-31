// Type-checks the TypeScript examples in the guides of docs/ against the library's source, so an
// example can't use a method or option that doesn't exist. The examples of the pt-BR pages are the
// same as the English ones, which is checked too.
//
// Names an example uses without declaring them are left alone, except the ones in PRELUDE, which
// have their real types.
//
//   node scripts/check-doc-examples.mjs [FILTER]
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const docs = path.resolve(root, '../../docs')
const filter = process.argv[2] ?? ''
const skipDirs = [
	'api-reference',
	'voip-reference',
	'core-reference',
	'libsignal-reference',
	'node_modules',
	'pt-BR',
	'id',
	'migration',
	'release-notes'
]

/** the pages about baileys-voip, whose types are not in this package */
const isVoipPage = page => path.dirname(page) === 'calls' && path.basename(page) !== 'call-events.mdx'

const PRELUDE = {
	makeWASocket: "typeof import('baileys').default",
	sock: "import('baileys').WASocket",
	jid: 'string',
	groupJid: 'string',
	m: "import('baileys').WAMessage",
	msg: "import('baileys').WAMessage",
	message: "import('baileys').WAMessage",
	key: "import('baileys').WAMessageKey",
	result: "Awaited<ReturnType<import('baileys').WASocket['executeUSyncQuery']>>",
	state: "import('baileys').AuthenticationState",
	saveCreds: '() => Promise<void>'
}

const pages = dir =>
	readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
		if (skipDirs.includes(entry.name)) return []
		const full = path.join(dir, entry.name)
		return entry.isDirectory() ? pages(full) : entry.name.endsWith('.mdx') ? [full] : []
	})

const blocksOf = file => {
	const blocks = []
	let block
	readFileSync(file, 'utf8')
		.split('\n')
		.forEach((line, i) => {
			const fence = /^(\s*)```\s*(\w*)/.exec(line)
			if (!fence) {
				block?.lines.push(line)
			} else if (block) {
				blocks.push(block)
				block = undefined
			} else {
				block = { language: fence[2], line: i + 2, lines: [] }
			}
		})
	return blocks.filter(b => b.language === 'typescript' || b.language === 'ts')
}

// the code without comments, layout and the wording of its strings, which the pt-BR pages translate
const codeOf = source => {
	const file = ts.createSourceFile('x.ts', source, ts.ScriptTarget.Latest, true)
	const tokens = []
	const visit = node => {
		const children = node.getChildren(file)
		// TypeScript has the text of a template in these parts, and what is in ${} in nodes of their own
		if (ts.isStringLiteral(node) || ts.isTemplateLiteralToken(node)) tokens.push("''")
		else if (children.length) children.forEach(visit)
		else tokens.push(node.getText(file))
	}
	visit(file)
	return tokens.filter(Boolean).join(' ')
}

const problems = []
const files = new Map()
let count = 0
for (const page of pages(docs)) {
	const name = path.relative(docs, page)
	if (!name.includes(filter)) continue
	const blocks = blocksOf(page)
	const mirror = path.join(docs, 'pt-BR', name)
	if (!existsSync(mirror)) {
		problems.push(`${name} has no page in docs/pt-BR`)
	} else {
		const [en, pt] = [blocks, blocksOf(mirror)].map(list => list.map(b => codeOf(b.lines.join('\n'))))
		if (en.length !== pt.length) {
			problems.push(`${name} has ${en.length} examples, docs/pt-BR/${name} has ${pt.length}`)
		} else {
			en.forEach((text, i) => {
				if (pt[i] !== text) problems.push(`${name}:${blocks[i].line} the example differs in docs/pt-BR/${name}`)
			})
		}
	}

	if (isVoipPage(name)) continue
	for (const block of blocks) {
		count++
		const source = block.lines.join('\n')
		const parsed = ts.createSourceFile('x.ts', source, ts.ScriptTarget.Latest, true)
		const declared = new Set()
		const visit = node => {
			if (
				(ts.isVariableDeclaration(node) ||
					ts.isFunctionDeclaration(node) ||
					ts.isImportSpecifier(node) ||
					ts.isImportClause(node)) &&
				node.name
			) {
				declared.add(node.name.getText(parsed))
			}

			if (ts.isBindingElement(node)) declared.add(node.name.getText(parsed))
			ts.forEachChild(node, visit)
		}
		parsed.statements.forEach(visit)
		const prelude = Object.entries(PRELUDE)
			.filter(([key]) => !declared.has(key))
			.map(([key, type]) => `declare const ${key}: ${type};`)
			.join('')
		const virtual = path.join(root, `src/__docs__/${name.replace(/\W/g, '_')}_${block.line}.ts`)
		files.set(virtual, { text: `export {};${prelude}\n${source}`, page: name, line: block.line })
	}
}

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
const options = {
	...config.options,
	noEmit: true,
	noUnusedLocals: false,
	noUnusedParameters: false,
	noImplicitAny: false,
	paths: { baileys: [path.join(root, 'src/index.ts')] }
}
const host = ts.createCompilerHost(options)
const { getSourceFile, fileExists, readFile } = host
host.fileExists = f => files.has(f) || fileExists(f)
host.readFile = f => files.get(f)?.text ?? readFile(f)
host.getSourceFile = (f, ...rest) =>
	files.has(f) ? ts.createSourceFile(f, files.get(f).text, ts.ScriptTarget.Latest, true) : getSourceFile(f, ...rest)
const program = ts.createProgram([...files.keys()], options, host)

// a name the example doesn't declare, and packages that aren't installed here
const IGNORED = new Set([2304, 2307, 2552, 2582, 7016, 18004])
for (const [file, { page, line }] of files) {
	const source = program.getSourceFile(file)
	for (const d of [...program.getSyntacticDiagnostics(source), ...program.getSemanticDiagnostics(source)]) {
		if (IGNORED.has(d.code)) continue
		const at = source.getLineAndCharacterOfPosition(d.start ?? 0).line
		problems.push(
			`${page}:${line + at - 1} TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, ' ').slice(0, 240)}`
		)
	}
}

for (const problem of problems) console.log(problem)
console.log(`\n${count} examples checked, ${problems.length} problem(s)`)
process.exitCode = problems.length ? 1 : 0
