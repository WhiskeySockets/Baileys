// The jobs that share the measurements of one pull request. The workflow reads this list, and the report names what is
// missing from it. Prints it as JSON.
import { pathToFileURL } from 'node:url'

const WORK_JOBS = 5

export const parts = [
	...Array.from({ length: WORK_JOBS }, (_, index) => ({
		name: `work on Node, ${index + 1} of ${WORK_JOBS}`,
		args: `--part work --shard ${index + 1}/${WORK_JOBS}`
	})),
	// without its compiler, WebAssembly says nothing
	{ name: 'work on Bun', args: '--part work --runtime bun --cases ^(binary|events|lid|sqlite)' },
	{ name: 'time on Node', args: '--part time' },
	{ name: 'time on Bun', args: '--part time --runtime bun' },
	{ name: 'calls, memory and size', args: '--part calls --part memory --part size --runtime node --runtime bun' }
]

if (import.meta.url === pathToFileURL(process.argv[1]).href) console.log(JSON.stringify(parts))
