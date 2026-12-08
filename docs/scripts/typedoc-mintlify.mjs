import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export async function load(app) {
  // The sync script passes the plugin it loaded, so a package without TypeDoc in
  // its own dependencies gets the same copy of the markdown theme.
  const markdownPlugin = process.env.TYPEDOC_PLUGIN_MARKDOWN || createRequire(resolve('package.json')).resolve('typedoc-plugin-markdown')
  const { MarkdownTheme } = await import(pathToFileURL(markdownPlugin))

  class MintlifyTheme extends MarkdownTheme {
    getRenderContext(page) {
      const context = super.getRenderContext(page)
      const renderDeclaration = context.partials.declarationType

      // The Markdown renderer drops the '?' from nested inline properties.
      // Keep TypeDoc's optional flags visible in the rendered signature.
      context.partials.declarationType = (model, options) => {
        if (!model.children?.some((child) => child.flags.isOptional)) {
          return renderDeclaration(model, options)
        }

        const children = model.children.map((child) =>
          child.flags.isOptional ? { ...child, name: `${child.name}?` } : child
        )
        return renderDeclaration({ ...model, children }, options)
      }

      return context
    }
  }

  app.renderer.defineTheme('mintlify', MintlifyTheme)
}
