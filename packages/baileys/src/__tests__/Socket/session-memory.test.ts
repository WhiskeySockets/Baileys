import { execFile } from 'child_process'
import { createRequire } from 'module'
import type { AddressInfo } from 'net'
import { join } from 'path'
import { promisify } from 'util'
import { WebSocketServer } from 'ws'

const run = promisify(execFile)

// the limits are for V8's heap
const describeOnNode = process.versions.bun === undefined ? describe : describe.skip

describeOnNode('live memory of an unconnected socket', () => {
	let measured: { socketKB: number }

	beforeAll(async () => {
		const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
		try {
			await new Promise(resolve => server.once('listening', resolve))
			const { port } = server.address() as AddressInfo
			const script = join(process.cwd(), 'src/__tests__/fixtures/session-memory.ts')
			const tsx = createRequire(join(process.cwd(), 'package.json')).resolve('tsx/cli')
			const { stdout } = await run(process.execPath, [tsx, '--expose-gc', script, `ws://127.0.0.1:${port}`], {
				env: { ...process.env, NODE_OPTIONS: '' },
				timeout: 100_000
			})
			measured = JSON.parse(stdout)
		} finally {
			for (const client of server.clients) client.terminate()
			server.close()
		}
	}, 120_000)

	it('stays under 500 KB, so no cache allocates its full limit up front', () => {
		expect(measured.socketKB).toBeGreaterThan(0)
		expect(measured.socketKB).toBeLessThan(500)
	})
})
