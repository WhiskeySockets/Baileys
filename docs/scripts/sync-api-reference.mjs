#!/usr/bin/env node
// Regenerates the API reference from the Baileys sources.
//
// The site lives in docs/ of the Baileys monorepo, so by default it documents the
// workspace's own packages/baileys. --ref documents a branch or tag of the GitHub
// repository instead (both the monorepo layout and the older single-package one).
//
// TypeDoc reads the library's TypeScript and emits one markdown file per
// exported symbol. This script converts that output into Mintlify MDX —
// rewriting the relative links TypeDoc emits into site routes, so readers can
// click from one type to another — and rewrites the API tabs in docs.json.
//
//   node scripts/sync-api-reference.mjs                 # sync from this checkout
//   node scripts/sync-api-reference.mjs --ref v7.0.0    # sync from a tag or branch on GitHub
//   node scripts/sync-api-reference.mjs --check         # report staleness, write nothing
//
// Everything under api-reference/ is generated except the hand-written overview.

import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, posix, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SOURCE_REPO = 'https://github.com/WhiskeySockets/Baileys.git'
const DEFAULT_REF = 'master'
// The Baileys package in this monorepo.
const WORKSPACE_PACKAGE = resolve(REPO_ROOT, '..', 'packages', 'baileys')
const DOCS_JSON = join(REPO_ROOT, 'docs.json')
const METADATA = join(REPO_ROOT, 'scripts', 'api-reference-source.json')
const OPTIONS_TEMPLATE = join(REPO_ROOT, 'scripts', 'typedoc.baileys.json')

const API = 'api-reference'
const OVERVIEW = `${API}/overview`
const TAB_LABELS = { en: 'API Reference', 'pt-BR': 'Referência da API' }

// TypeDoc's directory names, in the order they should appear in the sidebar.
const KIND_ORDER = ['functions', 'type-aliases', 'interfaces', 'classes', 'enumerations', 'variables']
const KIND_LABELS = {
  functions: 'Functions',
  'type-aliases': 'Type aliases',
  interfaces: 'Interfaces',
  classes: 'Classes',
  enumerations: 'Enumerations',
  variables: 'Variables'
}

const args = process.argv.slice(2)
const check = args.includes('--check')
const refIndex = args.indexOf('--ref')
const requestedRef = refIndex === -1 ? process.env.BAILEYS_REF : args[refIndex + 1]
if (refIndex !== -1 && !requestedRef) fail('--ref needs a branch name or tag')
const local = !requestedRef && existsSync(join(WORKSPACE_PACKAGE, 'package.json'))
// Source links point at master: after a release, that is where the documented code is.
const ref = requestedRef || DEFAULT_REF

const log = (message) => console.log(`[sync-api-reference] ${message}`)

function fail(message) {
  console.error(`[sync-api-reference] ${message}`)
  process.exit(1)
}

function run(command, commandArgs, cwd) {
  return execFileSync(command, commandArgs, { cwd, stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8' })
}

// Streams output instead of capturing it, for the slow steps worth watching.
function runVerbose(command, commandArgs, cwd) {
  execFileSync(command, commandArgs, { cwd, stdio: ['ignore', 'inherit', 'inherit'] })
}

function walk(dir, base = dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walk(full, base))
    else out.push(relative(base, full).split(sep).join('/'))
  }
  return out
}

// ---------------------------------------------------------------------------
// Route mapping
// ---------------------------------------------------------------------------

function toRoute(relPath) {
  const parts = relPath.replace(/\.md$/, '').split('/')

  // A directory's `index.md` is its landing page.
  if (parts[parts.length - 1] === 'index') parts[parts.length - 1] = 'overview'

  return [API, ...parts].join('/')
}

// ---------------------------------------------------------------------------
// Markdown -> MDX
// ---------------------------------------------------------------------------

const stripMarkdown = (text) =>
  text
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[`*_]/g, '')
    .replace(/\\(.)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()

const quote = (text) => `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`

// Pulls the symbol's own description out of a page.
//
// TypeDoc puts the doc comment in the preamble — after the signature blockquote
// and the source link, before the first `##`. Anything past that first heading
// documents a member rather than the symbol, so the search stops there.
function describe(body, kind, name) {
  const preamble = body.split(/^## /m)[0]

  for (const raw of preamble.split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('Defined in:')) continue
    if (/^[#>\-|[`]/.test(line) || line.startsWith('\\{')) continue

    // Judge on what is left once code spans and links are removed, so a line
    // that is really a type signature can't pass itself off as prose.
    const bare = line.replace(/`[^`]*`/g, ' ').replace(/\[[^\]]*\]\([^)]*\)/g, ' ').replace(/\\./g, ' ')
    if (bare.split(/\s+/).filter((word) => /[A-Za-z]{2}/.test(word)).length < 3) continue

    const sentence = stripMarkdown(line).split(/(?<=\.)\s/)[0]
    return sentence.length > 160 ? `${sentence.slice(0, 157).trimEnd()}...` : sentence
  }

  return `${kind} ${name} in the Baileys API.`
}

function coreCryptoSources(checkout) {
  const path = 'packages/core/src/crypto.rs'
  const file = resolve(checkout, '../../', path)
  if (!existsSync(file)) return new Map()

  const lines = readFileSync(file, 'utf8').split('\n')
  const sources = new Map()
  for (const [index, line] of lines.entries()) {
    const binding = line.match(/^#\[wasm_bindgen\(js_name = (\w+)\)\]$/)
    if (binding && lines[index + 1]?.startsWith('pub fn ')) {
      sources.set(binding[1], { path, line: index + 2 })
    }
  }
  return sources
}

function convert(relPath, source, coreSources) {
  const route = toRoute(relPath)
  const lines = source.split('\n')

  // The first heading is the page title, e.g. `# Type Alias: AnyMessageContent`.
  let kind = 'Symbol'
  let name = route.split('/').pop()
  const headingIndex = lines.findIndex((line) => line.startsWith('# '))
  if (headingIndex !== -1) {
    const heading = lines[headingIndex].slice(2).trim()
    const split = heading.match(/^([A-Za-z ]+):\s*(.+)$/)
    if (split) {
      kind = split[1]
      name = split[2]
    } else {
      name = heading
    }
    lines.splice(headingIndex, 1)
  }

  name = name.replace(/\\/g, '').replace(/\(\)$/, '').trim()

  // Mintlify renders the frontmatter title as the page's h1, so demote the
  // headings TypeDoc emits by one level to keep a single h1 per page.
  let body = lines
    .join('\n')
    .replace(/^\n+/, '')
    .trimEnd()

  // Rewrite TypeDoc's relative links into site routes. Absolute links (the
  // GitHub "Defined in" links) and bare anchors are left alone.
  body = body.replace(/\]\((?!https?:|\/|#)([^)\s]+?\.md)(#[^)\s]*)?\)/g, (_match, target, fragment = '') => {
    const resolved = posix.normalize(posix.join(posix.dirname(relPath), target))
    return `](/${toRoute(resolved)}${fragment})`
  })

  const coreSource = coreSources.get(name)
  if (kind === 'Function' && coreSource) {
    const { path, line } = coreSource
    const url = `${SOURCE_REPO.replace(/\.git$/, '')}/blob/${ref}/${path}#L${line}`
    body = body.replace(
      /^Defined in: core\/pkg\/baileys\\?_core\.d\.ts:\d+$/m,
      `Defined in: [${path}:${line}](${url})`
    )
  }

  const frontmatter = [
    '---',
    `title: ${quote(name)}`,
    `description: ${quote(describe(body, kind, name))}`,
    '---'
  ]
  return { route, content: `${frontmatter.join('\n')}\n\n${body}\n` }
}

// ---------------------------------------------------------------------------
// Navigation
// ---------------------------------------------------------------------------

// Landing pages first, then alphabetical.
function compareRoutes(a, b) {
  const aOverview = a.endsWith('/overview')
  const bOverview = b.endsWith('/overview')
  if (aOverview !== bOverview) return aOverview ? -1 : 1
  return a.localeCompare(b, 'en')
}

// Rebuilds the directory layout as a nested navigation tree: kind directories
// become groups, namespace directories become nested groups.
function buildTree(routes, prefix) {
  const pages = []
  const directories = new Map()

  for (const route of routes) {
    const rest = route.slice(prefix.length + 1)
    const slash = rest.indexOf('/')
    if (slash === -1) {
      pages.push(route)
      continue
    }
    const head = rest.slice(0, slash)
    if (!directories.has(head)) directories.set(head, [])
    directories.get(head).push(route)
  }

  const rank = (key) => {
    const index = KIND_ORDER.indexOf(key)
    return index === -1 ? KIND_ORDER.length : index
  }
  const keys = [...directories.keys()].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b, 'en'))

  return [
    ...pages.sort(compareRoutes),
    ...keys.map((key) => ({
      group: KIND_LABELS[key] || key,
      pages: buildTree(directories.get(key), `${prefix}/${key}`)
    }))
  ]
}

function sectionTab(routes) {
  const entries = buildTree(routes, API)
  return {
    tab: TAB_LABELS.en,
    groups: [
      { group: 'About', pages: [OVERVIEW, ...entries.filter((entry) => typeof entry === 'string')] },
      ...entries.filter((entry) => typeof entry !== 'string')
    ]
  }
}

function renderDocsJson(routes) {
  const docs = JSON.parse(readFileSync(DOCS_JSON, 'utf8'))
  const languages = docs.navigation?.languages
  if (!Array.isArray(languages)) fail('docs.json has no navigation.languages array')

  const generatedLabels = new Set(Object.values(TAB_LABELS))
  const handWritten = (tabs) => (tabs || []).filter((tab) => !generatedLabels.has(tab.tab))

  const en = languages.find((entry) => entry.language === 'en')
  if (!en) fail('docs.json has no "en" language block')
  en.tabs = [...handWritten(en.tabs), sectionTab(routes)]

  // Only the hand-written overview is translated. Link to English for any
  // language without its own overview.
  for (const language of languages) {
    if (language.language === 'en') continue
    const overview = `${language.language}/${OVERVIEW}`
    const tab = TAB_LABELS[language.language] || TAB_LABELS.en
    const reference = existsSync(join(REPO_ROOT, `${overview}.mdx`))
      ? { tab, pages: [overview] }
      : { tab, href: `/${OVERVIEW}` }
    language.tabs = [...handWritten(language.tabs), reference]
  }

  return `${JSON.stringify(docs, null, 2)}\n`
}

// ---------------------------------------------------------------------------

const workdir = realpathSync(mkdtempSync(join(tmpdir(), 'baileys-typedoc-')))
let optionsPath

try {
  let checkout
  let sha
  if (local) {
    // The workspace must be installed and built (`pnpm install && pnpm build`): TypeDoc
    // resolves the types Baileys imports from libsignal and @whiskeysockets/baileys-core.
    checkout = WORKSPACE_PACKAGE
    sha = run('git', ['rev-parse', 'HEAD'], checkout).trim()
    log(`documenting the workspace at ${sha.slice(0, 12)}`)
  } else {
    const clone = join(workdir, 'Baileys')
    log(`cloning ${SOURCE_REPO} at ${ref}`)
    run('git', ['clone', '--depth', '1', '--branch', ref, SOURCE_REPO, clone], workdir)
    sha = run('git', ['rev-parse', 'HEAD'], clone).trim()

    log('installing library dependencies')
    if (existsSync(join(clone, 'pnpm-workspace.yaml'))) {
      runVerbose('pnpm', ['install', '--frozen-lockfile'], clone)
      runVerbose('pnpm', ['build'], clone)
      checkout = join(clone, 'packages', 'baileys')
    } else {
      // TypeDoc reads the standalone package's TypeScript sources directly.
      const installArgs = existsSync(join(clone, 'package-lock.json'))
        ? ['ci', '--ignore-scripts', '--no-audit', '--no-fund']
        : ['install', '--ignore-scripts', '--no-audit', '--no-fund']
      runVerbose('npm', installArgs, clone)
      checkout = clone
    }
  }

  const version = JSON.parse(readFileSync(join(checkout, 'package.json'), 'utf8')).version
  log(`baileys@${version} at ${sha.slice(0, 12)}`)

  // The library's own typedoc.json is tuned for its standalone docs build, so
  // the site ships the options it needs. Pinning gitRevision to the ref keeps
  // the "Defined in" links stable between runs — without it every source URL
  // embeds the current commit SHA and every page churns on every sync.
  const options = JSON.parse(readFileSync(OPTIONS_TEMPLATE, 'utf8'))
  options.gitRevision = ref
  options.plugin.push(join(REPO_ROOT, 'scripts', 'typedoc-mintlify.mjs'))
  options.theme = 'mintlify'
  const generatedDir = join(workdir, 'typedoc-markdown')
  options.out = generatedDir
  const optionsFile = `typedoc.mintlify.${randomUUID()}.json`
  optionsPath = join(checkout, optionsFile)
  writeFileSync(optionsPath, JSON.stringify(options, null, 2))

  // The options path stays relative to the checkout: on macOS an absolute path
  // resolves through the /var -> /private/var symlink, and TypeDoc then fails to
  // match its entry point against the tsconfig `include`.
  log('running typedoc')
  runVerbose(join(checkout, 'node_modules', '.bin', 'typedoc'), ['--options', `./${optionsFile}`], checkout)

  if (!existsSync(generatedDir)) throw new Error('typedoc produced no markdown output')

  const sourceFiles = walk(generatedDir).filter((file) => file.endsWith('.md'))
  if (!sourceFiles.length) throw new Error('typedoc produced no markdown pages')
  log(`converting ${sourceFiles.length} pages`)

  const pages = new Map()
  const coreSources = coreCryptoSources(checkout)

  for (const relPath of sourceFiles) {
    const { route, content } = convert(relPath, readFileSync(join(generatedDir, relPath), 'utf8'), coreSources)
    // TypeDoc's top-level index just restates the sidebar.
    if (route === OVERVIEW) continue

    pages.set(route, content)
  }

  // Work out what would change before touching anything, so --check can report
  // staleness without leaving the tree dirty.
  const stale = []
  for (const [route, content] of pages) {
    const target = join(REPO_ROOT, `${route}.mdx`)
    if (!existsSync(target) || readFileSync(target, 'utf8') !== content) stale.push(`${route}.mdx`)
  }

  const orphans = []
  const apiDir = join(REPO_ROOT, API)
  if (existsSync(apiDir)) {
    for (const file of walk(apiDir)) {
      const key = `${API}/${file}`
      if (key === `${OVERVIEW}.mdx` || pages.has(key.replace(/\.mdx$/, ''))) continue
      orphans.push(key)
    }
  }

  const nextDocsJson = renderDocsJson([...pages.keys()])
  const docsJsonStale = readFileSync(DOCS_JSON, 'utf8') !== nextDocsJson

  const metadata = `${JSON.stringify(
    {
      source: 'https://github.com/WhiskeySockets/Baileys',
      ref: local ? 'workspace' : ref,
      // A workspace sync can include uncommitted sources, and committing the
      // generated pages changes HEAD. Use the generated output to check freshness.
      ...(local ? {} : { commit: sha }),
      version,
      pages: pages.size,
      generator: 'typedoc + typedoc-plugin-markdown'
    },
    null,
    2
  )}\n`
  const metadataStale = !existsSync(METADATA) || readFileSync(METADATA, 'utf8') !== metadata

  const changed = stale.length > 0 || orphans.length > 0 || docsJsonStale || metadataStale

  if (check) {
    if (changed) {
      log(`${stale.length} pages out of date, ${orphans.length} orphaned, docs.json ${docsJsonStale ? 'stale' : 'current'}, source metadata ${metadataStale ? 'stale' : 'current'}`)
      console.error('[sync-api-reference] generated reference is stale; run `node scripts/sync-api-reference.mjs`')
      process.exitCode = 1
    } else {
      log(`generated reference is up to date (${pages.size} pages)`)
      console.log('changed=false')
    }
  } else {
    for (const [route, content] of pages) {
      const target = join(REPO_ROOT, `${route}.mdx`)
      mkdirSync(dirname(target), { recursive: true })
      if (!existsSync(target) || readFileSync(target, 'utf8') !== content) writeFileSync(target, content)
    }
    for (const orphan of orphans) rmSync(join(REPO_ROOT, orphan))
    if (docsJsonStale) writeFileSync(DOCS_JSON, nextDocsJson)
    if (metadataStale) writeFileSync(METADATA, metadata)

    log(`${pages.size} API pages, ${stale.length} changed, ${orphans.length} removed`)
    console.log(`changed=${changed}`)
  }
} finally {
  if (optionsPath) rmSync(optionsPath, { force: true })
  rmSync(workdir, { recursive: true, force: true })
}
