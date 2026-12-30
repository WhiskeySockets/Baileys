// Copies the call tester's page into the build output, next to dist/tester/server.js.
import { chmodSync, copyFileSync } from 'node:fs'

for (const file of ['page.html', 'page.js']) copyFileSync(`src/tester/${file}`, `dist/tester/${file}`)
chmodSync('dist/tester/server.js', 0o755)
