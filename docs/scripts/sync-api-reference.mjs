#!/usr/bin/env node
// Generates the API references of the packages in this monorepo.
//
// TypeDoc reads the TypeScript sources. `reference/pages.mjs` says which symbols go on which
// page, and `reference/render.mjs` writes the pages. This script runs them, and updates the
// reference tabs and the versions in docs.json.
//
//   node scripts/sync-api-reference.mjs                 # from this checkout
//   node scripts/sync-api-reference.mjs --ref v7.0.0    # from a tag or branch on GitHub
//   node scripts/sync-api-reference.mjs --check         # report what is out of date, write nothing
//
// Everything in the reference folders is generated, except the overviews.

import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readGuides } from './reference/guides.mjs'
import { NOTES } from './reference/notes.mjs'
import { HIDDEN, PAGES } from './reference/pages.mjs'
import { createReference } from './reference/render.mjs'

const DOCS = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const WORKSPACE = resolve(DOCS, '..', 'packages')
const DOCS_JSON = join(DOCS, 'docs.json')
const LINKS = join(DOCS, 'reference-links.js')
const REPOSITORY = 'https://github.com/WhiskeySockets/Baileys'

// One reference per package, in the reference tab of a docs.json product. baileys-voip and
// baileys-core are part of baileys there. Older tags do not have every package: those are
// skipped, and their pages removed.
const TAB = { en: 'API Reference', 'pt-BR': 'Referência da API' }
const SECTIONS = [
  {
    package: 'baileys',
    folder: 'baileys',
    route: 'api-reference',
    product: 'baileys',
    typedoc: { exclude: ['**/WAProto/**', '**/packages/proto/**', '**/node_modules/protococktail/**'] },
    required: true
  },
  {
    package: 'baileys-voip',
    folder: 'voip',
    route: 'voip-reference',
    product: 'baileys',
    group: { group: 'Voice and video calls', tag: 'New' },
    // The WASM build is not there, and the constructors that take its types are internal.
    typedoc: { excludeInternal: true, skipErrorChecking: true }
  },
  {
    package: 'baileys-core',
    folder: 'core',
    route: 'core-reference',
    product: 'baileys',
    group: { group: 'Rust core', expanded: false },
    typedoc: { entryPoints: ['ts/index.ts'], skipErrorChecking: true }
  },
  {
    package: 'libsignal',
    folder: 'libsignal',
    route: 'libsignal-reference',
    product: 'libsignal',
    typedoc: { entryPoints: ['src/index.ts', 'src/crypto.ts', 'src/curve.ts', 'src/session-format.ts'], tsconfig: 'tsconfig.build.json' }
  }
]

const args = process.argv.slice(2)
const check = args.includes('--check')
const refIndex = args.indexOf('--ref')
const requestedRef = refIndex === -1 ? process.env.BAILEYS_REF : args[refIndex + 1]

const log = (message) => console.log(`[sync-api-reference] ${message}`)
function fail(message) {
  console.error(`[sync-api-reference] ${message}`)
  process.exit(1)
}
if (refIndex !== -1 && !requestedRef) fail('--ref needs a branch name or tag')

// Source links point at master: after a release, that is where the documented code is.
const ref = requestedRef || 'master'
const run = (command, commandArgs, cwd) => execFileSync(command, commandArgs, { cwd, stdio: ['ignore', 'inherit', 'inherit'] })

function walk(dir, base = dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name)
    return entry.isDirectory() ? walk(full, base) : [relative(base, full).split(sep).join('/')]
  })
}

/** Finds each package in this checkout, or in a clone of the requested ref. */
function locate(workdir) {
  if (!requestedRef) return { root: WORKSPACE, folderOf: (section) => join(WORKSPACE, section.folder) }

  const clone = join(workdir, 'Baileys')
  log(`cloning ${REPOSITORY} at ${ref}`)
  run('git', ['clone', '--depth', '1', '--branch', ref, `${REPOSITORY}.git`, clone], workdir)
  if (existsSync(join(clone, 'pnpm-workspace.yaml'))) {
    run('pnpm', ['install', '--frozen-lockfile'], clone)
    run('pnpm', ['build'], clone)
    return { root: join(clone, 'packages'), folderOf: (section) => join(clone, 'packages', section.folder) }
  }
  // Before the monorepo, the repository was the package.
  run('npm', [existsSync(join(clone, 'package-lock.json')) ? 'ci' : 'install', '--ignore-scripts', '--no-audit', '--no-fund'], clone)
  return { root: clone, folderOf: (section) => (section.required ? clone : undefined) }
}

/** TypeDoc's JSON for one package. */
function extract(section, folder, root, typedoc, workdir) {
  const json = join(workdir, `${section.package}.json`)
  // The path stays relative: on macOS an absolute one goes through the /var -> /private/var
  // link, and TypeDoc then does not match the entry point against the tsconfig.
  const options = `typedoc.${randomUUID()}.json`
  writeFileSync(
    join(folder, options),
    JSON.stringify({
      entryPoints: ['src/index.ts'],
      excludePrivate: true,
      excludeProtected: true,
      excludeExternals: true,
      readme: 'none',
      basePath: root,
      gitRevision: ref,
      validation: { notExported: false, notDocumented: false, invalidLink: true },
      ...section.typedoc,
      plugin: [],
      json
    })
  )
  try {
    log(`reading ${section.package}`)
    run(typedoc, ['--options', `./${options}`], folder)
  } finally {
    rmSync(join(folder, options), { force: true })
  }
  return JSON.parse(readFileSync(json, 'utf8'))
}

/** Where the Rust core defines what its generated declarations export. */
function rustSources(core) {
  const found = new Map()
  const dir = core && join(core, 'src')
  if (!dir || !existsSync(dir)) return found
  for (const file of readdirSync(dir).filter((name) => name.endsWith('.rs')).sort()) {
    readFileSync(join(dir, file), 'utf8').split('\n').forEach((line, index) => {
      const name = line.match(/^#\[wasm_bindgen\(js_name = (\w+)/)?.[1] || line.match(/^pub struct (\w+)/)?.[1]
      if (name && !found.has(name)) found.set(name, `${REPOSITORY}/blob/${ref}/packages/core/src/${file}#L${index + 1}`)
    })
  }
  return found
}

/** The text of a constant's value. TypeDoc only gives the short ones. */
function initializers(root, ts) {
  const parsed = new Map()
  return (symbol) => {
    const { fileName } = symbol.sources?.[0] || {}
    const path = fileName && join(root, fileName)
    if (!path || path.endsWith('.d.ts') || !existsSync(path)) return undefined
    if (!parsed.has(path)) parsed.set(path, ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true))
    for (const statement of parsed.get(path).statements) {
      if (!ts.isVariableStatement(statement)) continue
      const value = statement.declarationList.declarations.find((declaration) => declaration.name.getText() === symbol.name)?.initializer
      if (value) return (ts.isAsExpression(value) || ts.isSatisfiesExpression(value) ? value.expression : value).getText()
    }
  }
}

/**
 * The members of a type the package does not export, such as the options that many kinds of
 * message share. TypeDoc leaves them out, but people still need to know them.
 */
function localTypes(folder, ts) {
  const parsed = new Map()
  const textOf = (comment) => (typeof comment === 'string' ? comment : ts.getTextOfJSDocComment(comment) || '')
  return (type) => {
    const { sourceFileName, qualifiedName } = typeof type.target === 'object' ? type.target : {}
    const path = sourceFileName?.startsWith('src/') && join(folder, sourceFileName)
    if (!path || !existsSync(path)) return undefined
    if (!parsed.has(path)) parsed.set(path, ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true))
    const found = parsed.get(path).statements.find((node) => (ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) && node.name.text === qualifiedName)
    const members = found && (ts.isInterfaceDeclaration(found) ? found.members : ts.isTypeLiteralNode(found.type) && found.type.members)
    if (!members) return undefined
    const textOfType = (member) =>
      ts.isMethodSignature(member)
        ? `${member.typeParameters ? `<${member.typeParameters.map((p) => p.getText()).join(', ')}>` : ''}(${member.parameters.map((p) => p.getText()).join(', ')}) => ${member.type.getText()}`
        : member.type.getText()
    return members.filter((member) => ts.isPropertySignature(member) || ts.isMethodSignature(member)).map((member) => ({
      name: member.name.getText().replace(/^'|'$/g, ''),
      flags: { isOptional: Boolean(member.questionToken) },
      type: { type: 'raw', text: textOfType(member).replace(/\s+/g, ' ') },
      comment: { summary: ts.getJSDocCommentsAndTags(member).filter(ts.isJSDoc).map((doc) => ({ kind: 'text', text: textOf(doc.comment).replace(/\{@link (\S+?)\}/g, '`$1`') })) }
    }))
  }
}

/** Prettier only works asynchronously, so the pages are rendered once to collect the code and once to use it. */
async function withFormatting(prettier, render) {
  const wanted = new Set()
  render((text) => {
    wanted.add(text)
    return text
  })
  const formatted = new Map()
  for (const text of wanted) {
    try {
      formatted.set(text, await prettier.format(text, { parser: 'typescript', semi: false, singleQuote: true, trailingComma: 'none', printWidth: 88, tabWidth: 2 }))
    } catch {
      formatted.set(text, text)
    }
  }
  return render((text) => formatted.get(text))
}

/** Every name of a product on one page, so that people can jump to it. */
function namesPage([main, ...others]) {
  const byName = (a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }) || (a.name < b.name ? -1 : 1)
  const list = (heading, entries) =>
    entries.length ? [`## ${heading}\n\n<div className="ref-names">\n\n${entries.sort(byName).map(({ name, address }) => `- [\`${name}\`](${address})`).join('\n')}\n\n</div>`] : []
  const names = ({ reference }, internal) => reference.names.filter((entry) => entry.internal === internal)
  const parts = [
    ...list(main.section.package, names(main, false)),
    ...others.flatMap((other) => list(other.section.package, names(other, false))),
    ...list('Internals', [main, ...others].flatMap((result) => names(result, true)))
  ]
  return `---\ntitle: "All names"\ndescription: "Everything ${main.section.package} exports, from A to Z."\n---\n\n${parts.join('\n\n')}\n`
}

/** Lets reference-links.js turn the names in code into links, on every page of the site. */
function linksFile(results) {
  const pages = {}
  const add = (name, address, kind) => {
    const [page, anchor = ''] = address.split('#')
    ;((pages[page] ??= {})[kind] ??= []).push(anchor === name.toLowerCase() ? name : `${name}#${anchor}`)
  }
  const taken = new Set()
  for (const { reference } of results) {
    for (const [name, address] of reference.addresses) {
      if (taken.has(name) || !address) continue
      taken.add(name)
      add(name, address, 'names')
    }
    for (const [name, address] of reference.methods) add(name, address, 'methods')
  }
  const runtime = readFileSync(join(DOCS, 'scripts', 'reference', 'links-runtime.js'), 'utf8')
  return runtime.replace('/* PAGES */ {}', JSON.stringify(pages))
}

/** The first package fills the tab. The others get a group each, and their internals join its own. */
function referenceGroups([main, ...others]) {
  const internals = main.reference.navigation.filter((group) => group.internal)
  const shown = (groups) => groups.map(({ internal, ...group }) => group)
  const groups = [
    { group: 'Reference', pages: [`${main.section.route}/overview`, `${main.section.route}/names`] },
    ...shown(main.reference.navigation.filter((group) => !group.internal))
  ]
  for (const { section, reference } of others) {
    const pages = reference.navigation.filter((group) => !group.internal).flatMap((group) => group.pages)
    groups.push({ ...section.group, pages: [`${section.route}/overview`, ...pages] })
    const hidden = reference.navigation.filter((group) => group.internal).flatMap((group) => group.pages)
    if (hidden.length) internals[0]?.pages.push({ group: section.package, pages: hidden })
  }
  return [...groups, ...shown(internals)]
}

function docsJson(results) {
  const docs = JSON.parse(readFileSync(DOCS_JSON, 'utf8'))
  for (const { language, products } of docs.navigation.languages) {
    for (const product of new Set(SECTIONS.map((section) => section.product))) {
      const [current, notes] = products?.find((entry) => entry.product === product)?.versions || []
      if (!current) {
        // A language without a reference tab may not carry every product yet.
        if (!TAB[language]) continue
        fail(`docs.json has no ${product} product with a version for "${language}"`)
      }
      const own = results.filter(({ section }) => section.product === product)
      if (own.length) current.version = `v${own[0].version}`
      // Languages without a reference tab still get their version label updated above.
      if (!TAB[language]) continue
      // The version menu's "Release notes" lists the same pages as the sidebar. Mintlify ignores a href there.
      const releases = (current.tabs?.[0].groups || []).filter((group) => group.pages.some((page) => /release-notes\/overview$/.test(page)))
      if (notes && releases.length) notes.groups = releases
      current.tabs = (current.tabs || []).filter((tab) => tab.tab !== TAB[language])

      if (!own.length) continue
      current.tabs.push(
        language === 'en'
          ? { tab: TAB.en, groups: referenceGroups(own) }
          : // Only the overviews are translated.
            { tab: TAB[language], pages: own.map(({ section }) => `${language}/${section.route}/overview`) }
      )
    }
  }
  return `${JSON.stringify(docs, null, 2)}\n`
}

// ---------------------------------------------------------------------------

const workdir = realpathSync(mkdtempSync(join(tmpdir(), 'baileys-reference-')))

try {
  const { root, folderOf } = locate(workdir)
  const baileys = folderOf(SECTIONS[0])
  if (!existsSync(join(baileys, 'package.json'))) fail('there is no baileys package in the source tree')
  // TypeDoc, TypeScript and Prettier are dev dependencies of the baileys package.
  const require = createRequire(join(baileys, 'package.json'))
  const ts = require('typescript')
  const prettier = require('prettier')
  const typedoc = join(baileys, 'node_modules', '.bin', 'typedoc')

  const guides = readGuides(DOCS, ts)
  const rust = rustSources(folderOf(SECTIONS.find((section) => section.package === 'baileys-core')))
  const external = new Map()
  const results = []
  const writes = new Map()
  const removals = []

  for (const section of SECTIONS) {
    const folder = folderOf(section)
    const pages = new Map()
    if (folder && existsSync(join(folder, 'package.json'))) {
      const { version } = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8'))
      const project = extract(section, folder, root, typedoc, workdir)
      const reference = await withFormatting(prettier, (format) =>
        createReference({
          project,
          groups: PAGES[section.package],
          route: section.route,
          packageName: section.package,
          hidden: HIDDEN[section.package],
          notes: NOTES[section.package],
          sourceUrl: (symbol) => symbol.sources?.[0]?.url || rust.get(symbol.name),
          initializer: initializers(root, ts),
          local: localTypes(folder, ts),
          format,
          guides,
          external
        })
      )
      for (const [name, address] of reference.addresses) if (!external.has(name)) external.set(name, address)
      for (const [route, content] of reference.pages) pages.set(route, content)
      results.push({ section, version, reference })

      const internal = reference.names.filter((entry) => entry.internal).length
      log(`${section.package}@${version}: ${pages.size} pages, ${reference.names.length - internal} public names, ${internal} internal`)
      if (reference.missing.length) log(`pages.mjs lists names that ${section.package} does not export: ${reference.missing.join(', ')}`)
      if (reference.undocumented.length) log(`no description in the source or notes.mjs: ${reference.undocumented.join(', ')}`)
    } else log(`there is no ${section.package} package here, so its reference is left out`)

    for (const [route, content] of pages) {
      const target = join(DOCS, `${route}.mdx`)
      if (!existsSync(target) || readFileSync(target, 'utf8') !== content) writes.set(target, content)
    }
    const dir = join(DOCS, section.route)
    for (const file of existsSync(dir) ? walk(dir) : []) {
      if (file === 'names.mdx' && !section.group) continue
      if (file !== 'overview.mdx' && !pages.has(`${section.route}/${file.replace(/\.mdx$/, '')}`)) removals.push(join(dir, file))
    }
  }

  const products = [...new Set(results.map(({ section }) => section.product))]
  const names = products.map((product) => results.filter(({ section }) => section.product === product)).map((own) => [join(DOCS, own[0].section.route, 'names.mdx'), namesPage(own)])
  for (const [target, content] of [[DOCS_JSON, docsJson(results)], [LINKS, linksFile(results)], ...names]) {
    if (!existsSync(target) || readFileSync(target, 'utf8') !== content) writes.set(target, content)
  }

  const changed = writes.size > 0 || removals.length > 0
  if (check) {
    if (changed) {
      for (const file of [...writes.keys(), ...removals].slice(0, 20)) log(`out of date: ${relative(DOCS, file)}`)
      fail(`${writes.size + removals.length} files are out of date; run \`node scripts/sync-api-reference.mjs\``)
    }
    log('the references are up to date')
  } else {
    for (const [target, content] of writes) {
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, content)
    }
    for (const file of removals) rmSync(file)
    log(`${writes.size} files written, ${removals.length} removed`)
  }
  console.log(`changed=${changed}`)
} finally {
  rmSync(workdir, { recursive: true, force: true })
}
