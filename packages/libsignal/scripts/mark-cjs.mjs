// The package is `"type": "module"`, so the CommonJS build needs its own
// package.json for Node to load its `.js` files as CommonJS.
import { writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

writeFileSync(
	fileURLToPath(new URL('../dist/cjs/package.json', import.meta.url)),
	JSON.stringify({ type: 'commonjs' }, null, '\t') + '\n'
)
