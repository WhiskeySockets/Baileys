// Finds where the guides use a method, function or event, so that the reference can link
// to the section and show its example. The guides' examples are type-checked in CI.
import { readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { slug } from './render.mjs'

const SKIP = new Set(['pt-BR', 'id', 'api-reference', 'voip-reference', 'core-reference', 'libsignal-reference', 'release-notes', 'migration', 'contribute', 'community', 'images', 'scripts', 'node_modules'])
const MAX_LINES = 14

function* mdxFiles(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (entry.isDirectory()) {
      if (!SKIP.has(entry.name)) yield* mdxFiles(join(dir, entry.name))
    } else if (entry.name.endsWith('.mdx')) yield join(dir, entry.name)
  }
}

export function readGuides(root, ts) {
  const titles = new Map()
  const sections = []

  for (const file of mdxFiles(root)) {
    const text = readFileSync(file, 'utf8')
    const route = `/${relative(root, file).replace(/\.mdx$/, '')}`
    const title = text.match(/^title: "?(.*?)"?$/m)?.[1]
    if (!title) continue
    titles.set(route, title)

    let section = { address: route, title, code: [], text: '' }
    sections.push(section)
    let block
    for (const line of text.replace(/^---\n[\s\S]*?\n---\n/, '').split('\n')) {
      if (block) {
        if (line.trim() === '```') {
          if (/^(ts|typescript|js)\b/.test(block.language)) section.code.push(block.lines.join('\n'))
          block = undefined
        } else block.lines.push(line)
        continue
      }
      const fence = line.match(/^\s*```(\S*)/)
      const heading = line.match(/^(##|###) (.+)$/)
      if (fence) block = { language: fence[1], lines: [] }
      else if (heading) {
        const name = heading[2].replace(/`/g, '')
        section = { address: `${route}#${slug(name)}`, title: name, code: [], text: '' }
        titles.set(section.address, name)
        sections.push(section)
      } else section.text += `${line}\n`
    }
  }

  const link = (address) => {
    const title = titles.get(address) || titles.get(address.split('#')[0])
    return title && `[${title.replace(/([[\]])/g, '\\$1')}](${address})`
  }

  /** The smallest statement around the first call, with the comments right above it. */
  function example(code, matches) {
    const source = ts.createSourceFile('example.ts', code, ts.ScriptTarget.Latest, true)
    let found
    const visit = (node, statement) => {
      if (found) return
      const inside = ts.isStatement(node) && !ts.isBlock(node) ? node : statement
      if (ts.isCallExpression(node) && matches(node.expression)) found = inside
      else ts.forEachChild(node, (child) => visit(child, inside))
    }
    visit(source)
    if (!found) return undefined
    const all = code.trim()
    if (all.split('\n').length <= 5) return all
    const start = code.lastIndexOf('\n', found.getStart()) + 1
    const lines = code.slice(start, found.getEnd()).split('\n')
    const margin = Math.min(...lines.filter((line) => line.trim()).map((line) => line.match(/^\s*/)[0].length))
    return lines.length <= MAX_LINES ? lines.map((line) => line.slice(margin)).join('\n') : undefined
  }

  /** Sections whose code calls `name`, or `sock.name` for a method: the most specific ones first. */
  function uses(name, method) {
    const pattern = new RegExp(method ? `\\bsock\\??\\.${name}\\(` : `(?<![.\\w])${name}\\(`)
    const matches = (expression) =>
      method
        ? ts.isPropertyAccessExpression(expression) && expression.name.text === name && /^sock\??$/.test(expression.expression.getText())
        : ts.isIdentifier(expression) && expression.text === name

    const found = sections
      .map((section) => ({ section, code: section.code.find((block) => pattern.test(block)) }))
      .filter(({ code }) => code)
      .map((entry) => ({ ...entry, size: entry.section.code.join('\n').length + (entry.section.text.includes(name) ? 0 : 5000) }))
      .sort((a, b) => a.size - b.size)
    // groupCreate() first links to "Create a group".
    const words = name.split(/(?=[A-Z])/).map((word) => word.toLowerCase().replace(/s$/, ''))
    const fit = ({ section }) => words.filter((word) => section.title?.toLowerCase().includes(word)).length
    return {
      links: [...found].sort((a, b) => fit(b) - fit(a)).slice(0, 2).map(({ section }) => link(section.address)),
      example: found.map(({ code }) => example(code, matches)).find(Boolean)
    }
  }

  const event = (name) =>
    sections
      .filter((section) => section.address.startsWith('/concepts/event-reference') === false && section.code.some((block) => block.includes(`'${name}'`)))
      .sort((a, b) => a.code.join('').length - b.code.join('').length)
      .slice(0, 2)
      .map((section) => link(section.address))

  return { link, uses, event }
}
