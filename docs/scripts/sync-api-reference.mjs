#!/usr/bin/env node
// Regenerates the API references from the Baileys sources.
//
// The site lives in docs/ of the Baileys monorepo, so by default it documents the
// workspace's own packages: packages/baileys in the API Reference tab and, when it
// exists, packages/voip (baileys-voip) in the VoIP Reference tab. --ref documents a
// branch or tag of the GitHub repository instead (both the monorepo layout and the
// older single-package one).
//
// TypeDoc reads the library's TypeScript and emits one markdown file per
// exported symbol. This script converts that output into Mintlify MDX —
// rewriting the relative links TypeDoc emits into site routes, so readers can
// click from one type to another — and rewrites the API tabs and package versions in docs.json.
//
//   node scripts/sync-api-reference.mjs                 # sync from this checkout
//   node scripts/sync-api-reference.mjs --ref v7.0.0    # sync from a tag or branch on GitHub
//   node scripts/sync-api-reference.mjs --check         # report staleness, write nothing
//
// Everything under api-reference/ and voip-reference/ is generated except the
// hand-written overviews.

import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, posix, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SOURCE_REPO = 'https://github.com/WhiskeySockets/Baileys.git'
const DEFAULT_REF = 'master'
// The packages directory of this monorepo.
const WORKSPACE_PACKAGES = resolve(REPO_ROOT, '..', 'packages')
const DOCS_JSON = join(REPO_ROOT, 'docs.json')

// One generated tab per documented package, in the docs.json product with the name
// of the package. Only `baileys` is required: the other
// packages are skipped, and their generated pages and tab removed, when the source
// tree does not have them (older tags, or before the package lands on master).
const SECTIONS = [
  {
    dir: 'api-reference',
    packageDir: 'baileys',
    packageName: 'baileys',
    title: 'Baileys',
    options: 'typedoc.baileys.json',
    metadata: 'api-reference-source.json',
    labels: { en: 'API Reference', 'pt-BR': 'Referência da API' },
    required: true
  },
  {
    dir: 'voip-reference',
    packageDir: 'voip',
    packageName: 'baileys-voip',
    title: 'baileys-voip',
    options: 'typedoc.voip.json',
    metadata: 'voip-reference-source.json',
    labels: { en: 'VoIP Reference', 'pt-BR': 'Referência de VoIP' },
    required: false
  }
]
const overviewOf = (section) => `${section.dir}/overview`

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
const local = !requestedRef && existsSync(join(WORKSPACE_PACKAGES, 'baileys', 'package.json'))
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

function toRoute(section, relPath) {
  const parts = relPath.replace(/\.md$/, '').split('/')

  // A directory's `index.md` is its landing page.
  if (parts[parts.length - 1] === 'index') parts[parts.length - 1] = 'overview'

  return [section.dir, ...parts].join('/')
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
function describe(body, kind, name, title) {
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

  return `${kind} ${name} in the ${title} API.`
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

function convert(section, relPath, source, coreSources) {
  const route = toRoute(section, relPath)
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
    return `](/${toRoute(section, resolved)}${fragment})`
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
    `description: ${quote(describe(body, kind, name, section.title))}`,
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

function sectionTab(section, routes) {
  const entries = buildTree(routes, section.dir)
  return {
    tab: section.labels.en,
    groups: [
      { group: 'About', pages: [overviewOf(section), ...entries.filter((entry) => typeof entry === 'string')] },
      ...entries.filter((entry) => typeof entry !== 'string')
    ]
  }
}

// `results` holds the version and the generated routes of each section whose package
// exists. Sections without a package get no tab.
function renderDocsJson(results) {
  const docs = JSON.parse(readFileSync(DOCS_JSON, 'utf8'))
  const languages = docs.navigation?.languages
  if (!Array.isArray(languages)) fail('docs.json has no navigation.languages array')

  // Only the hand-written overview is translated. Link to English for any
  // language without its own overview.
  const referenceTab = (section, language, routes) => {
    if (language === 'en') return sectionTab(section, routes)
    const overview = `${language}/${overviewOf(section)}`
    const tab = section.labels[language] || section.labels.en
    return existsSync(join(REPO_ROOT, `${overview}.mdx`))
      ? { tab, pages: [overview] }
      : { tab, href: `/${overviewOf(section)}` }
  }

  for (const { language, products } of languages) {
    for (const section of SECTIONS) {
      const current = products?.find((entry) => entry.product === section.packageName)?.versions?.[0]
      if (!current) fail(`docs.json has no ${section.packageName} product with a version for "${language}"`)

      const generatedLabels = Object.values(section.labels)
      current.tabs = (current.tabs || []).filter((tab) => !generatedLabels.includes(tab.tab))

      const result = results.find((entry) => entry.section === section)
      if (!result) continue
      current.version = `v${result.version}`
      current.tabs.push(referenceTab(section, language, result.routes))
    }
  }

  return `${JSON.stringify(docs, null, 2)}\n`
}

// ---------------------------------------------------------------------------

// Runs TypeDoc on one package and converts its output. Returns the pages by route.
function generate(section, checkout, toolchain) {
  // Each package ships the options the site needs: the library's own typedoc.json
  // is tuned for its standalone docs build. Pinning gitRevision to the ref keeps
  // the "Defined in" links stable between runs — without it every source URL
  // embeds the current commit SHA and every page churns on every sync.
  const options = JSON.parse(readFileSync(join(REPO_ROOT, 'scripts', section.options), 'utf8'))
  options.gitRevision = ref
  // TypeDoc otherwise shows "Defined in" paths relative to the common directory of
  // every file it read, which moves with the dependencies it happens to resolve.
  options.basePath = toolchain.basePath
  // Plugins resolve from the Baileys package, which has TypeDoc installed, so a
  // package without TypeDoc in its own devDependencies can still be documented.
  options.plugin = options.plugin.map((plugin) => (plugin === 'typedoc-plugin-markdown' ? toolchain.markdownPlugin : plugin))
  options.plugin.push(join(REPO_ROOT, 'scripts', 'typedoc-mintlify.mjs'))
  options.theme = 'mintlify'
  if (section.externalLinks) options.externalSymbolLinkMappings = section.externalLinks
  const generatedDir = join(workdir, `typedoc-${section.packageDir}`)
  options.out = generatedDir
  const optionsFile = `typedoc.mintlify.${randomUUID()}.json`
  const optionsPath = join(checkout, optionsFile)
  writeFileSync(optionsPath, JSON.stringify(options, null, 2))

  try {
    // The options path stays relative to the checkout: on macOS an absolute path
    // resolves through the /var -> /private/var symlink, and TypeDoc then fails to
    // match its entry point against the tsconfig `include`.
    log(`running typedoc for ${section.packageName}`)
    execFileSync(toolchain.typedoc, ['--options', `./${optionsFile}`], {
      cwd: checkout,
      stdio: ['ignore', 'inherit', 'inherit'],
      env: { ...process.env, TYPEDOC_PLUGIN_MARKDOWN: toolchain.markdownPlugin }
    })
  } finally {
    rmSync(optionsPath, { force: true })
  }

  if (!existsSync(generatedDir)) throw new Error(`typedoc produced no markdown output for ${section.packageName}`)

  const sourceFiles = walk(generatedDir).filter((file) => file.endsWith('.md'))
  if (!sourceFiles.length) throw new Error(`typedoc produced no markdown pages for ${section.packageName}`)
  log(`converting ${sourceFiles.length} ${section.packageName} pages`)

  const pages = new Map()
  const coreSources = section.packageDir === 'baileys' ? coreCryptoSources(checkout) : new Map()

  for (const relPath of sourceFiles) {
    const { route, content } = convert(section, relPath, readFileSync(join(generatedDir, relPath), 'utf8'), coreSources)
    // TypeDoc's top-level index just restates the sidebar.
    if (route === overviewOf(section)) continue

    pages.set(route, content)
  }
  return pages
}

// Maps each symbol name documented in a section to its page, so another package's
// reference can link the types it imports from that one.
function linkMappings(pages) {
  const names = {}
  for (const route of pages.keys()) {
    const parts = route.split('/')
    // Only top-level symbols: kind/name. Namespace members are left unlinked.
    if (parts.length === 3) names[parts[2]] = `/${route}`
  }
  return names
}

const workdir = realpathSync(mkdtempSync(join(tmpdir(), 'baileys-typedoc-')))

try {
  // Where each package lives in the source tree, or null when it has none.
  let packages
  // The directory "Defined in" paths are shown relative to: `baileys/src/...`.
  let basePath
  let sha
  if (local) {
    // The workspace must be installed and built (`pnpm install && pnpm build`): TypeDoc
    // resolves the types Baileys imports from libsignal and baileys-core.
    packages = (section) => join(WORKSPACE_PACKAGES, section.packageDir)
    basePath = WORKSPACE_PACKAGES
    sha = run('git', ['rev-parse', 'HEAD'], WORKSPACE_PACKAGES).trim()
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
      packages = (section) => join(clone, 'packages', section.packageDir)
      basePath = join(clone, 'packages')
    } else {
      // TypeDoc reads the standalone package's TypeScript sources directly.
      const installArgs = existsSync(join(clone, 'package-lock.json'))
        ? ['ci', '--ignore-scripts', '--no-audit', '--no-fund']
        : ['install', '--ignore-scripts', '--no-audit', '--no-fund']
      runVerbose('npm', installArgs, clone)
      packages = (section) => (section.packageDir === 'baileys' ? clone : null)
      basePath = clone
    }
  }

  // TypeDoc and its markdown plugin are dev dependencies of the Baileys package.
  const baileysCheckout = packages(SECTIONS[0])
  const toolchain = {
    basePath,
    typedoc: join(baileysCheckout, 'node_modules', '.bin', 'typedoc'),
    markdownPlugin: createRequire(join(baileysCheckout, 'package.json')).resolve('typedoc-plugin-markdown')
  }

  const results = []
  const writes = new Map()
  const removals = []
  let baileysPages

  for (const section of SECTIONS) {
    const checkout = packages(section)
    const present = checkout !== null && existsSync(join(checkout, 'package.json'))
    if (!present && section.required) fail(`no ${section.packageName} package in the source tree`)

    let pages = new Map()
    let metadata = null
    if (present) {
      const version = JSON.parse(readFileSync(join(checkout, 'package.json'), 'utf8')).version
      log(`${section.packageName}@${version} at ${sha.slice(0, 12)}`)

      // Link the Baileys types a package's signatures mention to their API Reference pages.
      if (section.packageDir !== 'baileys' && baileysPages) {
        section.externalLinks = { baileys: linkMappings(baileysPages) }
      }
      pages = generate(section, checkout, toolchain)
      if (section.packageDir === 'baileys') baileysPages = pages
      results.push({ section, version, routes: [...pages.keys()] })

      metadata = `${JSON.stringify(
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
    } else {
      log(`no ${section.packageName} package in the source tree; skipping the ${section.labels.en} tab`)
    }

    // Work out what would change before touching anything, so --check can report
    // staleness without leaving the tree dirty.
    for (const [route, content] of pages) {
      const target = join(REPO_ROOT, `${route}.mdx`)
      if (!existsSync(target) || readFileSync(target, 'utf8') !== content) writes.set(target, content)
    }

    const dir = join(REPO_ROOT, section.dir)
    if (existsSync(dir)) {
      for (const file of walk(dir)) {
        const key = `${section.dir}/${file}`
        if (key === `${overviewOf(section)}.mdx` || pages.has(key.replace(/\.mdx$/, ''))) continue
        removals.push(join(REPO_ROOT, key))
      }
    }

    const metadataPath = join(REPO_ROOT, 'scripts', section.metadata)
    if (metadata === null) {
      if (existsSync(metadataPath)) removals.push(metadataPath)
    } else if (!existsSync(metadataPath) || readFileSync(metadataPath, 'utf8') !== metadata) {
      writes.set(metadataPath, metadata)
    }
  }

  const nextDocsJson = renderDocsJson(results)
  const docsJsonStale = readFileSync(DOCS_JSON, 'utf8') !== nextDocsJson
  const pageCount = results.reduce((total, { routes }) => total + routes.length, 0)
  const summary = results.map(({ section, routes }) => `${routes.length} ${section.packageName}`).join(', ')

  const changed = writes.size > 0 || removals.length > 0 || docsJsonStale

  if (check) {
    if (changed) {
      log(`${writes.size} files out of date, ${removals.length} orphaned, docs.json ${docsJsonStale ? 'stale' : 'current'}`)
      console.error('[sync-api-reference] generated reference is stale; run `node scripts/sync-api-reference.mjs`')
      process.exitCode = 1
    } else {
      log(`generated reference is up to date (${pageCount} pages: ${summary})`)
      console.log('changed=false')
    }
  } else {
    for (const [target, content] of writes) {
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, content)
    }
    for (const file of removals) rmSync(file)
    if (docsJsonStale) writeFileSync(DOCS_JSON, nextDocsJson)

    log(`${pageCount} reference pages (${summary}), ${writes.size} files changed, ${removals.length} removed`)
    console.log(`changed=${changed}`)
  }
} finally {
  rmSync(workdir, { recursive: true, force: true })
}
