// Turns TypeDoc's JSON into the pages listed in pages.mjs.
const KIND = { enum: 8, variable: 32, function: 64, class: 128, interface: 256, constructor: 512, property: 1024, method: 2048, accessor: 262144, type: 2097152, reference: 4194304 }
const SITE = 'https://baileys.wiki'

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------

/** Plain text that MDX must not read as JSX or an expression. Code spans stay as they are. */
const escapeText = (text) =>
  text
    .replace(/\\'/g, "'")
    .replace(/\s+—\s*/g, ', ')
    .split(/(`[^`]*`)/)
    .map((part, index) => (index % 2 ? part : part.replace(/\\?([{}<])/g, '\\$1')))
    .join('')

export const slug = (heading) =>
  heading
    .toLowerCase()
    .replace(/\./g, '-')
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .trim()
    .replace(/\s+/g, '-')

const firstSentence = (text) => {
  const line = text.split(/\n\s*\n/)[0].replace(/\s*\n\s*/g, ' ').trim()
  const end = line.search(/(?<!\b(?:e\.g|i\.e|vs))[.!?](?=\s+[A-Z`[])/)
  return (end === -1 ? line : line.slice(0, end + 1)).replace(/:$/, '.')
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

const nameOfReference = (type) => {
  const qualified = typeof type.target === 'object' ? type.target?.qualifiedName : undefined
  // Members of the protobuf namespace are only clear with it: proto.IMessage.
  if (type.package === 'protococktail' && qualified && !qualified.includes('/')) return qualified.startsWith('proto.') ? qualified : type.name
  return type.name
}

const literal = (value) => {
  if (typeof value === 'string') return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
  if (value && typeof value === 'object') return `${value.negative ? '-' : ''}${value.value}n`
  return String(value)
}

const key = (name) => (/^[\w$]+$/.test(name) || name.startsWith('[') ? name : `'${name.replace(/^"|"$/g, '')}'`)

const parametersOf = (signature) =>
  (signature.parameters || []).map((parameter) => ({
    ...parameter,
    // Rust writes private_key, JavaScript privateKey.
    name: parameter.name === '__namedParameters' ? 'options' : parameter.name.replace(/(?<=[a-z0-9])_([a-z])/g, (_, letter) => letter.toUpperCase()),
    optional: Boolean(parameter.flags?.isOptional || parameter.defaultValue !== undefined)
  }))

const printParameters = (signature) =>
  parametersOf(signature)
    .map((p) => `${p.flags?.isRest ? '...' : ''}${p.name}${p.optional ? '?' : ''}: ${printType(p.type)}`)
    .join(', ')

const printGenerics = (parameters) =>
  parameters?.length
    ? `<${parameters.map((p) => p.name + (p.type ? ` extends ${printType(p.type)}` : '') + (p.default ? ` = ${printType(p.default)}` : '')).join(', ')}>`
    : ''

const printSignature = (signature, arrow) =>
  `${printGenerics(signature.typeParameters)}(${printParameters(signature)})${arrow ? ' =>' : ':'} ${printType(signature.type)}`

function printObject(declaration) {
  if (declaration.signatures?.length && !declaration.children?.length) {
    const constructors = declaration.signatures[0].kind === 16384
    return (constructors ? 'new ' : '') + printSignature(declaration.signatures[0], true)
  }

  const members = (declaration.children || []).map((child) => {
    const name = `${child.flags?.isReadonly ? 'readonly ' : ''}${key(child.name)}${child.flags?.isOptional ? '?' : ''}`
    if (child.signatures) return child.signatures.map((s) => `${name}${printSignature(s)}`).join('; ')
    return `${name}: ${printType(child.type || child.getSignature?.type)}`
  })
  for (const index of declaration.indexSignatures || []) {
    members.push(`[${index.parameters.map((p) => `${p.name}: ${printType(p.type)}`).join(', ')}]: ${printType(index.type)}`)
  }
  for (const signature of declaration.children?.length ? declaration.signatures || [] : []) members.push(printSignature(signature))
  return members.length ? `{ ${members.join('; ')} }` : '{}'
}

const wrap = (type, kinds) => {
  const text = printType(type)
  const isFunction = type.type === 'reflection' && type.declaration.signatures && !type.declaration.children
  return kinds.includes(type.type) || isFunction ? `(${text})` : text
}

export function printType(type) {
  if (!type) return 'unknown'
  switch (type.type) {
    case 'raw': return type.text
    case 'literal': return literal(type.value)
    case 'reference':
      if (type.name === 'Uint8Array') return type.name
      return nameOfReference(type) + (type.typeArguments?.length ? `<${type.typeArguments.map(printType).join(', ')}>` : '')
    case 'array': return `${wrap(type.elementType, ['union', 'intersection', 'typeOperator', 'query', 'conditional'])}[]`
    case 'union': return [...type.types].sort((a, b) => isNothing(a) - isNothing(b)).map((t) => wrap(t, ['conditional'])).join(' | ')
    case 'intersection': return type.types.map((t) => wrap(t, ['union', 'conditional'])).join(' & ')
    case 'reflection': return printObject(type.declaration)
    case 'indexedAccess': return `${wrap(type.objectType, ['union', 'intersection', 'typeOperator', 'query'])}[${printType(type.indexType)}]`
    case 'tuple': return `[${(type.elements || []).map(printType).join(', ')}]`
    case 'namedTupleMember': return `${type.name}${type.isOptional ? '?' : ''}: ${printType(type.element)}`
    case 'optional': return `${printType(type.elementType)}?`
    case 'rest': return `...${printType(type.elementType)}`
    case 'typeOperator': return `${type.operator} ${wrap(type.target, ['union', 'intersection'])}`
    case 'query': return `typeof ${printType(type.queryType)}`
    case 'templateLiteral': return `\`${type.head}${type.tail.map(([t, text]) => `\${${printType(t)}}${text}`).join('')}\``
    case 'conditional': return `${printType(type.checkType)} extends ${printType(type.extendsType)} ? ${printType(type.trueType)} : ${printType(type.falseType)}`
    case 'mapped': {
      const modifier = (value, word) => (value === '+' ? word : value === '-' ? `-${word}` : '')
      return `{ ${modifier(type.readonlyModifier, 'readonly ')}[${type.parameter} in ${printType(type.parameterType)}${type.nameType ? ` as ${printType(type.nameType)}` : ''}]${modifier(type.optionalModifier, '?')}: ${printType(type.templateType)} }`
    }
    case 'predicate': return `${type.asserts ? 'asserts ' : ''}${type.name}${type.targetType ? ` is ${printType(type.targetType)}` : ''}`
    case 'inferred': return `infer ${type.name}`
    default: return type.name || 'unknown'
  }
}

const isNothing = (type) => Number(type.name === 'undefined' || (type.type === 'literal' && type.value === null))

/** The members of the objects in a type, and the named types it also includes. */
function membersOf(type, local = () => undefined) {
  const fields = new Map()
  const includes = []
  const visit = (t, inUnion) => {
    if (t.type === 'union' || t.type === 'intersection') return t.types.forEach((part) => visit(part, inUnion || t.type === 'union'))
    if (t.type === 'reflection' && t.declaration.children) {
      for (const child of t.declaration.children) {
        const seen = fields.get(child.name)
        if (!seen) {
          fields.set(child.name, { ...child, inUnion })
          continue
        }
        const known = seen.type?.type === 'union' ? seen.type.types : [seen.type]
        const texts = known.map(printType)
        const added = (child.type?.type === 'union' ? child.type.types : [child.type]).filter((part) => !texts.includes(printType(part)))
        if (added.length) seen.type = { type: 'union', types: [...known, ...added] }
        if (!seen.comment && child.comment) seen.comment = child.comment
      }
      return
    }
    if (t.type === 'reference') {
      const unexported = local(t)
      if (unexported) for (const child of unexported) if (!fields.has(child.name)) fields.set(child.name, { ...child, inUnion })
      if (!unexported) includes.push(t)
    }
  }
  visit(type, false)
  return { fields: [...fields.values()], includes }
}

// ---------------------------------------------------------------------------
// The renderer of one package
// ---------------------------------------------------------------------------

/**
 * @param options.project TypeDoc's JSON
 * @param options.groups the pages of the package, from pages.mjs
 * @param options.route the folder of the reference, such as `api-reference`
 * @param options.sourceUrl gives the GitHub address of a declaration, or undefined
 * @param options.initializer gives the source text of a constant's value, or undefined
 * @param options.local gives the members of a type that the package does not export, or undefined
 * @param options.format formats TypeScript
 * @param options.guides finds examples and guide sections, see guides.mjs
 * @param options.external links names of the other packages: package -> name -> address
 */
export function createReference({ project, groups, route, packageName, hidden = [], notes = {}, sourceUrl, initializer, local, format, guides, external }) {
  const symbols = new Map()
  for (const child of project.children || []) {
    // Several entry points make one module each.
    for (const symbol of child.kind === 2 ? child.children || [] : [child]) {
      if (hidden.includes(symbol.name) || symbol.kind === KIND.reference) continue
      const same = symbols.get(symbol.name)
      // An interface with a constant of the same name is a class in disguise.
      if (same) {
        const [shape, value] = same.kind === KIND.interface ? [same, symbol] : [symbol, same]
        if (shape.kind === KIND.interface && value.kind === KIND.variable) {
          symbols.set(symbol.name, { ...shape, constructorType: value.type?.declaration?.signatures?.[0] })
        }
        continue
      }
      symbols.set(symbol.name, symbol)
    }
  }

  const fileOf = (symbol) => symbol.sources?.[0]?.fileName || ''
  const lineOf = (symbol) => symbol.sources?.[0]?.line || 0

  // --- Which page owns which symbol -------------------------------------------------

  const pages = groups.flatMap((group) => group.pages.map((page) => ({ ...page, group: group.group, internal: Boolean(group.internal), symbols: [] })))
  const owner = new Map()
  const place = (page, symbol) => {
    if (owner.has(symbol.name)) return
    owner.set(symbol.name, page)
    page.symbols.push(symbol)
  }
  for (const page of pages) {
    for (const name of [page.methods, ...(page.covers || [])]) if (symbols.has(name)) owner.set(name, page)
  }
  for (const page of pages) {
    for (const name of page.names || []) if (symbols.has(name)) place(page, symbols.get(name))
  }
  const byFile = [...symbols.values()].sort((a, b) => fileOf(a).localeCompare(fileOf(b)) || lineOf(a) - lineOf(b))
  for (const page of pages) {
    for (const file of page.files || []) {
      for (const symbol of byFile) if (fileOf(symbol).includes(file)) place(page, symbol)
    }
  }
  const rest = pages.find((page) => page.rest)
  for (const symbol of byFile) {
    if (owner.has(symbol.name)) continue
    if (!rest) throw new Error(`no page of ${packageName} takes ${symbol.name}`)
    place(rest, symbol)
  }

  // --- Comments --------------------------------------------------------------------

  const isDeprecated = (item) => Boolean(commentOf(item)?.blockTags?.some((tag) => tag.tag === '@deprecated'))
  const commentOf = (item) => item.comment || item.signatures?.[0]?.comment || item.getSignature?.comment || item.type?.declaration?.signatures?.[0]?.comment

  const headingOf = (symbol) => (symbol.kind === KIND.function ? `${symbol.name}()` : symbol.name)
  const constantsOn = (page) => page.symbols.filter((s) => s.kind === KIND.variable && !isDeprecated(s) && !showsValue(s))

  const addressOf = (name) => {
    const page = owner.get(name)
    if (!page) return undefined
    const base = `/${route}/${page.slug}`
    if (page.methods === name || page.covers?.includes(name)) return base
    const symbol = symbols.get(name)
    if (isDeprecated(symbol)) return `${base}#deprecated`
    if (constantsOn(page).includes(symbol)) return `${base}#constants`
    return `${base}#${slug(headingOf(symbol))}`
  }

  const methodAddress = new Map()
  for (const page of pages) {
    const type = page.methods && symbols.get(page.methods)
    for (const member of type ? type.type?.declaration?.children || type.children || [] : []) {
      methodAddress.set(member.name, `/${route}/${page.slug}#${isDeprecated(member) ? 'deprecated' : signaturesOf(member) ? slug(member.name) : 'properties'}`)
    }
  }

  const link = (part) => {
    const label = part.text.trim()
    const name = label.replace(/\(\)$/, '')
    const address = addressOf(name) || methodAddress.get(name.split('.').pop()) || external.get(name)
    return address ? `[\`${label}\`](${address})` : `\`${label}\``
  }

  const render = (parts) =>
    (parts || [])
      .map((part) => (part.kind === 'text' ? escapeText(part.text) : part.kind === 'inline-tag' ? link(part) : part.text))
      .join('')
      .replace(new RegExp(`${SITE}(/[\\w/#-]+)`, 'g'), '$1')
      .trim()

  const summaryOf = (item, noteKey) => {
    const text = render(commentOf(item)?.summary)
    return text || notes[noteKey] || ''
  }
  const tagsOf = (item, tag) => {
    const own = [item.comment, item.signatures?.[0]?.comment, item.type?.declaration?.signatures?.[0]?.comment, item.getSignature?.comment]
    return [...new Set(own.flatMap((comment) => (comment?.blockTags || []).filter((block) => block.tag === tag).map((block) => render(block.content))))]
  }

  // --- Pieces ----------------------------------------------------------------------

  const code = (text, options = '') => {
    const lines = format(text).trimEnd()
    return `\`\`\`ts${options || lines.split('\n').length > 32 ? ` ${options || 'expandable'}` : ''}\n${lines}\n\`\`\``
  }

  /** Formats a type that stands alone. */
  const bare = (text) => {
    const lines = format(`type T = ${text}`).trimEnd().replace(/^type T =\s*/, '').split('\n')
    const margin = lines.length > 1 ? Math.min(...lines.slice(1).filter(Boolean).map((line) => line.match(/^ */)[0].length)) : 0
    return lines.map((line, index) => (index ? line.slice(margin) : line)).join('\n')
  }

  const attribute = (text) => `"${text.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"`

  /** The short type in a field's header. Long ones get a word there, and their full form below. */
  function shortType(type) {
    if (!type) return { text: 'unknown' }
    if (type.type === 'raw') return type.text.length <= 72 ? { text: type.text } : { text: 'object', full: type.text }
    const text = printType(type)
    const unwrapped = type.type === 'array' ? type.elementType : type
    const nested = unwrapped.type === 'reflection' && unwrapped.declaration.children?.length
    if (nested) return { text: type.type === 'array' ? 'object[]' : 'object', nested: membersOf(unwrapped, local).fields }
    if (text.length <= 72) return { text }
    if (type.type === 'reflection' && type.declaration.signatures) return { text: 'function', full: text }
    const { fields } = membersOf(unwrapped, local)
    return { text: type.type === 'array' ? 'array' : type.type === 'reflection' ? 'object' : type.type, full: text, nested: fields.length > 1 ? fields : undefined }
  }

  const indent = (text) => text.split('\n').map((line) => (line ? `  ${line}` : line)).join('\n')

  function field(item, { required, depth = 0, noteKey } = {}) {
    const name = item.name.replace(/^"|"$/g, '')
    const signature = item.signatures?.[0]
    const { text, full, nested } = signature
      ? shortType({ type: 'reflection', declaration: { signatures: [signature] } })
      : shortType(item.type || item.getSignature?.type)

    const attributes = [`name=${attribute(name)}`, `type=${attribute(text)}`]
    const fallback = tagsOf(item, '@default')[0]?.replace(/^```\w*\n?|\n?```$/g, '').trim().replace(/^`(.*)`$/s, '$1')
    if (required) attributes.push('required')
    if (fallback && !fallback.includes('\n') && fallback.length <= 40) attributes.push(`default=${attribute(fallback)}`)
    const deprecated = tagsOf(item, '@deprecated')[0]
    if (deprecated !== undefined) attributes.push('deprecated')

    const body = []
    const summary = summaryOf(item, noteKey)
    if (summary) body.push(capital(summary))
    if (deprecated) body.push(`Deprecated: ${deprecated}`)
    if (fallback && (fallback.includes('\n') || fallback.length > 40)) body.push(`Default:\n\n\`\`\`ts\n${fallback}\n\`\`\``)
    if (full) body.push(`\`\`\`ts\n${bare(full)}\n\`\`\``)
    const called = signature || item.type?.declaration?.signatures?.[0]
    for (const parameter of called ? parametersOf(called) : []) {
      const about = render(parameter.comment?.summary)
      if (about) body.push(`- \`${parameter.name}\`: ${about}`)
    }
    const returns = called && tagsOf({ comment: called.comment }, '@returns')[0]
    if (returns) body.push(`Returns ${returns}`)
    if (nested && depth < 3) {
      const inner = nested.map((child) => field(child, { required: !child.flags?.isOptional && !child.inUnion, depth: depth + 1 }))
      body.push(`<Expandable title="fields">\n${indent(inner.join('\n\n'))}\n</Expandable>`)
    }
    const guide = seeLinks(item)
    if (guide.length) body.push(`See ${guide.join(' and ')}.`)

    // Lists stay together, everything else is a paragraph.
    const joined = body.reduce((all, part, index) => all + (index ? (part.startsWith('- ') && body[index - 1].startsWith('- ') ? '\n' : '\n\n') : '') + part, '')
    return `<ResponseField ${attributes.join(' ')}>\n${indent(joined || ' ').trimEnd()}\n</ResponseField>`
  }

  const capital = (text) => (/^[a-z]+(?=[\s,.;'’-])/.test(text) ? text[0].toUpperCase() + text.slice(1) : text)

  const seeLinks = (item) =>
    tagsOf(item, '@see')
      .map((text) => text.replace(/^\[.*\]\((.*)\)$/, '$1'))
      .map((text) => (text.startsWith('/') ? guides.link(text) : undefined))
      .filter(Boolean)

  function footer(symbol, uses) {
    const links = [...new Set([...seeLinks(symbol), ...uses])].slice(0, 3)
    const source = sourceUrl(symbol)
    const parts = [...links, ...(source ? [`[Source](${source})`] : [])]
    return parts.length ? `<div className="ref-links">${parts.join(' ')}</div>` : ''
  }

  function throwsOf(item) {
    const entries = tagsOf(item, '@throws').map((text) => text.replace(/\s*\n\s*/g, ' '))
    if (!entries.length) return []
    return entries.length === 1 ? [`**Throws** ${entries[0]}`] : [`**Throws**\n\n${entries.map((text) => `- ${text}`).join('\n')}`]
  }

  /** A function or method, below its heading. */
  function callable(item, signatures, { prefix = '', note, uses = [], example }) {
    const parts = []
    const summary = summaryOf(item, note)
    if (summary) parts.push(summary)
    parts.push(signatures.map((signature) => signatureCode(prefix, item.name, signature)).join('\n\n'))

    const parameters = new Map()
    for (const signature of signatures) {
      for (const parameter of parametersOf(signature)) {
        const known = parameters.get(parameter.name)
        if (!known) parameters.set(parameter.name, { ...parameter, everywhere: signatures.every((s) => s.parameters?.some((p) => p.name === parameter.name)) })
        else if (!known.comment && parameter.comment) known.comment = parameter.comment
      }
    }
    // A parameter without a word about it adds nothing to the signature.
    const told = [...parameters.values()].filter((parameter) => render(parameter.comment?.summary) || shortType(parameter.type).nested)
    if (told.length) parts.push([...parameters.values()].map((p) => field(p, { required: !p.optional && p.everywhere })).join('\n\n'))

    const returns = tagsOf(item, '@returns')[0]
    if (returns) parts.push(`**Returns** ${returns}`)
    parts.push(...throwsOf(item))
    const examples = tagsOf(item, '@example')
    if (examples.length) parts.push(...examples.map(asExample))
    else if (example) parts.push(`\`\`\`ts Example\n${example}\n\`\`\``)
    parts.push(footer(item, uses))
    return parts.filter(Boolean).join('\n\n')
  }

  const asExample = (text) => (text.includes('```') ? text.replace(/```(\w+)?\n/, '```ts Example\n').replace(/\t/g, '  ') : `\`\`\`ts Example\n${text}\n\`\`\``)

  function signatureCode(prefix, name, signature) {
    const text = format(`function ${name}${printGenerics(signature.typeParameters)}(${printParameters(signature)}): ${printType(signature.type)}`)
    return `\`\`\`ts\n${prefix ? text.replace(/^function /, prefix) : text.trimEnd()}\n\`\`\``.replace(/\n\n```$/, '\n```')
  }

  // --- Symbols ---------------------------------------------------------------------

  function functionSection(symbol, internal) {
    const use = internal ? {} : guides.uses(symbol.name)
    return `### ${headingOf(symbol)}\n\n${callable(symbol, symbol.signatures, { note: symbol.name, uses: use.links, example: use.example })}`
  }

  function typeSection(symbol) {
    const parts = [`### ${symbol.name}`]
    const summary = summaryOf(symbol, symbol.name)
    if (summary) parts.push(summary)
    const generics = printGenerics(symbol.typeParameters)

    if (symbol.kind === KIND.enum) {
      const rows = [...symbol.children].sort((a, b) => lineOf(a) - lineOf(b)).map((member) => {
        const value = member.type?.type === 'literal' ? literal(member.type.value) : printType(member.type)
        return [`\`${member.name}\``, `\`${value}\``, cell(summaryOf(member, `${symbol.name}.${member.name}`))]
      })
      parts.push(table(['Name', 'Value', 'Meaning'], rows))
    } else if (symbol.kind === KIND.interface) {
      const base = (symbol.extendedTypes || []).filter((type) => type.name !== 'Error').map((type) => refLink(type))
      if (base.length) parts.push(`Has everything in ${base.join(' and ')}, and:`)
      const own = (symbol.children || []).filter((child) => !child.inheritedFrom && child.name !== 'free')
      if (symbol.constructorType) parts.push(signatureCode('new ', symbol.name, { ...symbol.constructorType, type: { type: 'intrinsic', name: symbol.name } }))
      if (own.length) parts.push(fieldsOf(own, symbol.name))
      else if (symbol.indexSignatures) parts.push(code(`type ${symbol.name}${generics} = ${printObject(symbol)}`))
    } else {
      const type = symbol.type
      const isObject = type?.type === 'reflection' && type.declaration.children?.length && !type.declaration.indexSignatures
      if (isObject) {
        parts.push(fieldsOf(type.declaration.children, symbol.name))
      } else {
        parts.push(code(`type ${symbol.name}${generics} = ${printType(type)}`))
        const { fields } = membersOf(type, local)
        const known = fields.filter((child) => summaryOf(child, `${symbol.name}.${child.name}`))
        if (known.length) parts.push(known.map((child) => field(child, { required: !child.flags?.isOptional && !child.inUnion, noteKey: `${symbol.name}.${child.name}` })).join('\n\n'))
        const signature = type.type === 'reflection' && type.declaration.signatures?.[0]
        if (signature) {
          const told = parametersOf(signature).filter((parameter) => render(parameter.comment?.summary))
          if (told.length) parts.push(told.map((p) => field(p, { required: !p.optional })).join('\n\n'))
          const returns = tagsOf({ comment: signature.comment }, '@returns')[0]
          if (returns) parts.push(`**Returns** ${returns}`)
        }
      }
    }
    parts.push(...tagsOf(symbol, '@example').map(asExample))
    parts.push(footer(symbol, []))
    return parts.filter(Boolean).join('\n\n')
  }

  function fieldsOf(children, parent, given) {
    const { first, required } = owner.get(parent)?.fields?.[parent] || {}
    const shown = inOrder(children, first).filter((child) => !child.name.startsWith('['))
    // Without a word about any of them, the declaration says the same in less space.
    if (!shown.some((child) => summaryOf(child, `${parent}.${child.name}`))) return code(`type ${parent} = ${printObject({ children: shown })}`)
    return shown
      .map((child) => field(child, { required: required ? required.includes(child.name) : !given && !child.flags?.isOptional, noteKey: `${parent}.${child.name}` }))
      .join('\n\n')
  }

  const refLink = (type) => {
    const address = addressOf(type.name) || external.get(type.name)
    return address ? `[\`${printType(type)}\`](${address})` : `\`${printType(type)}\``
  }

  function classSection(symbol) {
    const parts = [`### ${symbol.name}`]
    const summary = summaryOf(symbol, symbol.name)
    if (summary) parts.push(summary)
    const members = (symbol.children || []).filter((child) => !child.inheritedFrom && !/^(\[.*|free)$/.test(child.name) && !child.flags?.isPrivate)
    const base = (symbol.extendedTypes || []).map((type) => `\`${printType(type)}\``)
    if (base.length) parts.push(`Extends ${base.join(', ')}.`)

    const constructor = members.find((child) => child.kind === KIND.constructor)
    if (constructor && !constructor.signatures[0].inheritedFrom) {
      parts.push(signatureCode('new ', symbol.name, { ...constructor.signatures[0], type: { type: 'intrinsic', name: symbol.name } }))
      const told = parametersOf(constructor.signatures[0]).filter((parameter) => render(parameter.comment?.summary))
      if (told.length) parts.push(told.map((p) => field(p, { required: !p.optional })).join('\n\n'))
    }
    parts.push(...tagsOf(symbol, '@example').map(asExample), footer(symbol, []))

    const properties = members.filter((child) => (child.kind === KIND.property || child.kind === KIND.accessor) && !isDeprecated(child))
    if (properties.length) parts.push(fieldsOf(properties, symbol.name, true))
    const methods = members.filter((child) => child.kind === KIND.method && !isDeprecated(child)).sort((a, b) => lineOf(a) - lineOf(b))
    for (const method of methods) {
      parts.push(`#### ${symbol.name}.${method.name}\n\n${callable(method, method.signatures, { prefix: method.flags?.isStatic ? `${symbol.name}.` : '.', note: `${symbol.name}.${method.name}` })}`)
    }
    return parts.filter(Boolean).join('\n\n')
  }

  // --- Constants -------------------------------------------------------------------

  const valueOf = (symbol) => {
    const value = symbol.defaultValue
    if (value !== undefined && value !== '...') return value
    if (symbol.type?.type === 'literal') return literal(symbol.type.value)
    return initializer(symbol)
  }

  // Objects are worth showing, unless they are huge.
  function showsValue(symbol) {
    if (symbol.kind !== KIND.variable) return true
    const value = valueOf(symbol)
    return Boolean(value && value.includes('\n') && value.split('\n').length <= 90)
  }

  function constantSection(symbol) {
    const parts = [`### ${symbol.name}`]
    const summary = summaryOf(symbol, symbol.name)
    if (summary) parts.push(summary)
    parts.push(code(`const ${symbol.name} = ${valueOf(symbol)}`), footer(symbol, []))
    return parts.filter(Boolean).join('\n\n')
  }

  const constantRow = (symbol) => {
    const value = valueOf(symbol)
    const shown = value && value.length <= 60 && !value.includes('\n') ? value : printType(symbol.type)
    return [`\`${symbol.name}\``, shown.length <= 60 ? `\`${shown.replace(/\|/g, '\\|')}\`` : '', cell(summaryOf(symbol, symbol.name))]
  }

  const cell = (text) => text.replace(/\s*\n\s*/g, ' ').replace(/(?<!\\)\|/g, '\\|')
  const table = (head, rows) => {
    // Leave out a column nobody filled.
    const used = head.map((_, index) => rows.some((row) => row[index]))
    const line = (cells) => `| ${cells.filter((_, index) => used[index]).join(' | ')} |`
    return [line(head), line(head.map(() => '---')), ...rows.map(line)].join('\n')
  }

  // --- Socket methods and events ---------------------------------------------------

  function signaturesOf(member) {
    if (member.signatures) return member.signatures
    const declaration = member.type?.type === 'reflection' ? member.type.declaration : undefined
    return declaration?.signatures && !declaration.children?.length ? declaration.signatures : undefined
  }

  /** In the order of the source, after the ones that pages.mjs puts first. */
  const inOrder = (items, lead = [], nameOf = (item) => item.name) => {
    const rank = (item) => (lead.includes(nameOf(item)) ? lead.indexOf(nameOf(item)) : lead.length)
    return [...items].sort((a, b) => rank(a) - rank(b) || lineOf(a) - lineOf(b))
  }

  const membersOfType = (name, lead) => {
    const symbol = symbols.get(name)
    return inOrder(symbol?.type?.declaration?.children || symbol?.children || [], lead)
  }

  const overviewTable = (label, rows) => (rows.length < 4 ? '' : `<div className="ref-index">\n\n${table([label, 'What it does'], rows)}\n\n</div>`)

  function eventsOf(type, lead) {
    const found = new Map()
    const visit = (t) => {
      if (t.type === 'intersection') return t.types.forEach(visit)
      if (t.type === 'reflection') return (t.declaration.children || []).forEach((event) => found.set(bareName(event), event))
      if (t.type === 'reference' && symbols.get(t.name)?.type) visit(symbols.get(t.name).type)
    }
    visit(type)
    // The common ones first, then the events that belong with them, then the rest.
    const families = [...new Set(lead.map((name) => name.split(/[.-]/)[0]))]
    const rank = (event) => {
      const at = lead.indexOf(bareName(event))
      const family = families.indexOf(bareName(event).split(/[.-]/)[0])
      return at !== -1 ? at : lead.length + (family === -1 ? families.length : family)
    }
    return [...found.values()].map((event, index) => ({ event, index })).sort((a, b) => rank(a.event) - rank(b.event) || a.index - b.index).map(({ event }) => event)
  }

  const bareName = (item) => item.name.replace(/^"|"$/g, '')

  /** The named type a payload is made of: ConnectionState in Partial<ConnectionState>[]. */
  const payloadOf = (type) => {
    if (type.type === 'array') return payloadOf(type.elementType)
    if (type.type !== 'reference') return undefined
    return type.name === 'Partial' ? payloadOf(type.typeArguments[0]) : symbols.get(type.name)
  }

  function eventSection(event) {
    const name = bareName(event)
    const parts = [`### ${name}`]
    const summary = summaryOf(event)
    if (summary) parts.push(summary)
    const { nested } = shortType(event.type)
    parts.push(`\`\`\`ts\n${format(`sock.ev.on('${name}', (${argumentName(event.type)}: ${nested ? 'X' : printType(event.type)}) => {})`).trimEnd().replace(/: X\b/, '')}\n\`\`\``)
    if (nested) parts.push(nested.map((child) => field(child, { required: !child.flags?.isOptional && !child.inUnion })).join('\n\n'))
    const payload = payloadOf(event.type)
    const members = payload && (payload.children || payload.type?.declaration?.children || [])
    if (payload) parts.push(`${event.type.type === 'array' ? 'Each item is' : 'It carries'} ${/^Partial/.test(printType(event.type)) ? 'the changed fields of ' : 'a '}[\`${payload.name}\`](${addressOf(payload.name)}).`.replace(/carries a (?=\[`[AEIO])/, 'carries an ').replace(/is a (?=\[`[AEIO])/, 'is an '))
    if (members?.length && members.length <= 14 && members.some((child) => summaryOf(child))) {
      const fields = inOrder(members).map((child) => field(child, { depth: 1 }))
      parts.push(`<Expandable title="${payload.name}">\n${indent(fields.join('\n\n'))}\n</Expandable>`)
    }
    parts.push(footer(event, guides.event(name)))
    return parts.filter(Boolean).join('\n\n')
  }

  const argumentName = (type) => (type.type === 'array' ? 'items' : /^Partial/.test(printType(type)) ? 'update' : 'event')

  // --- Pages -----------------------------------------------------------------------

  function renderPage(page) {
    const sections = []
    const deprecated = []
    const addDeprecated = (label, item) => deprecated.push(`- \`${label}\`: ${(tagsOf(item, '@deprecated')[0] || 'do not use it in new code.').replace(/\s*\n\s*/g, ' ')}`)

    if (page.methods && symbols.has(page.methods)) {
      const members = membersOfType(page.methods, page.first)
      const live = members.filter((member) => !isDeprecated(member))
      members.filter(isDeprecated).forEach((member) => addDeprecated(`sock.${member.name}${signaturesOf(member) ? '()' : ''}`, member))
      const methods = live.filter(signaturesOf)
      const properties = live.filter((member) => !signaturesOf(member))

      const rows = methods.map((member) => [`[\`${member.name}()\`](#${slug(member.name)})`, cell(firstSentence(summaryOf(member)))])
      sections.push(`## Methods\n\n${[overviewTable('Method', rows), ...methods.map((member) => {
        const use = page.internal ? {} : guides.uses(member.name, true)
        return `### ${member.name}\n\n${callable(member, signaturesOf(member), { prefix: 'sock.', uses: use.links, example: use.example })}`
      })].filter(Boolean).join('\n\n')}`)
      if (properties.length) sections.push(`## Properties\n\n${properties.map((member) => field(member, {})).join('\n\n')}`)
    }

    if (page.events && symbols.has(page.events)) {
      const events = eventsOf(symbols.get(page.events).type, page.first)
      const rows = events.map((event) => [`[\`${bareName(event)}\`](#${slug(bareName(event))})`, cell(firstSentence(summaryOf(event)))])
      sections.push(`## All events\n\n${[`In TypeScript, \`${page.events}\` has the payload of every event.`, `<div className="ref-index">\n\n${table(['Event', 'When'], rows)}\n\n</div>`, ...events.map(eventSection)].join('\n\n')}`)
    }

    const live = page.symbols.filter((symbol) => !isDeprecated(symbol))
    page.symbols.filter(isDeprecated).forEach((symbol) => addDeprecated(headingOf(symbol), symbol))
    const inRows = constantsOn(page)
    const kinds = {
      Functions: live.filter((s) => s.kind === KIND.function).map((s) => functionSection(s, page.internal)),
      Classes: live.filter((s) => s.kind === KIND.class).map(classSection),
      Types: live.filter((s) => [KIND.type, KIND.interface, KIND.enum].includes(s.kind)).map(typeSection),
      Constants: [
        ...(inRows.length ? [table(['Name', 'Value', 'Meaning'], inRows.map(constantRow))] : []),
        ...live.filter((s) => s.kind === KIND.variable && !inRows.includes(s)).map(constantSection)
      ]
    }
    // A page about a type starts with it.
    const first = live[0] && !page.methods && !page.events ? live[0].kind : KIND.function
    const order = [KIND.type, KIND.interface].includes(first) ? ['Types', 'Functions', 'Classes', 'Constants'] : ['Functions', 'Classes', 'Types', 'Constants']
    for (const heading of order) {
      const entries = kinds[heading]
      if (!entries.length) continue
      const functions = heading === 'Functions' ? live.filter((s) => s.kind === KIND.function) : []
      const index = overviewTable('Function', functions.map((s) => [`[\`${s.name}()\`](#${slug(headingOf(s))})`, cell(firstSentence(summaryOf(s, s.name)))]))
      sections.push(`## ${heading}\n\n${[index, ...entries].filter(Boolean).join('\n\n')}`)
    }
    if (deprecated.length) sections.push(`## Deprecated\n\n${deprecated.join('\n')}`)
    if (!sections.length) return undefined

    const intro = []
    if (page.internal) intro.push('<Note>\n  Baileys uses these itself. They can change in any release, and most apps never need them.\n</Note>'.replace('Baileys uses', packageName === 'baileys' ? 'Baileys uses' : `\`${packageName}\` uses`))
    if (page.module) intro.push(`These come from their own entry point: \`import { … } from '${page.module}'\`.`)
    const links = (page.guides || []).map((guide) => guides.link(guide)).filter(Boolean)
    if (links.length) intro.push(`Guides: ${links.join(', ')}`)

    const quote = (text) => `"${text.replace(/"/g, '\\"')}"`
    const frontmatter = ['---', `title: ${quote(page.title)}`, ...(page.sidebarTitle ? [`sidebarTitle: ${quote(page.sidebarTitle)}`] : []), `description: ${quote(page.description)}`, ...(page.internal ? ['boost: 0.3'] : []), '---']
    return `${frontmatter.join('\n')}\n\n${[...intro, ...sections].join('\n\n')}\n`
  }

  const output = new Map()
  for (const page of pages) {
    const content = renderPage(page)
    if (content) output.set(`${route}/${page.slug}`, content)
  }

  const navigation = groups
    .map((group) => ({
      group: group.group,
      ...(group.internal ? { expanded: false, internal: true } : {}),
      pages: group.pages.map((page) => `${route}/${page.slug}`).filter((page) => output.has(page))
    }))
    .filter((group) => group.pages.length)

  const names = [...symbols.values()].map((symbol) => ({ name: headingOf(symbol), address: addressOf(symbol.name), internal: owner.get(symbol.name).internal }))
  const missing = pages.flatMap((page) => (page.names || []).filter((name) => !symbols.has(name)))
  const undocumented = [...symbols.values()].filter((symbol) => !summaryOf(symbol, symbol.name)).map((symbol) => symbol.name)
  return { pages: output, navigation, names, methods: methodAddress, addresses: new Map([...symbols.keys()].map((name) => [name, addressOf(name)])), missing, undocumented }
}
