import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { test } from 'node:test'
import { promisify } from 'node:util'

const run = promisify(execFile)

// Runs without a build: the library is one that prints random numbers when it should make its first key.
const DRAW = `
	import { randomBytes } from 'node:crypto'
	export const Curve = {
		generateKeyPair() {
			process.stdout.write(randomBytes(Number(process.env.SIZE)).toString('base64'), () => process.exit(0))
			throw new Error('drawn')
		}
	}
	process.on('uncaughtException', () => {})
	export const decodeBinaryNode = 0, encodeBinaryNode = 0, encodeWAMessage = 0, proto = 0, unpadRandomMax16 = 0
`
const STUBS = `
	import { registerHooks } from 'node:module'
	const urlOf = source => 'data:text/javascript,' + encodeURIComponent(source)
	registerHooks({
		resolve: (name, context, next) =>
			name === 'ws' ? { url: urlOf('export const WebSocketServer = 0'), shortCircuit: true }
			: name.endsWith('/lib/index.js') ? { url: urlOf(${JSON.stringify(DRAW)}), shortCircuit: true }
			: next(name, context)
	})
`

/** The first random numbers that a process gets which starts with `source`. */
const draw = async (source, size) => {
	const args = [
		'--import',
		`data:text/javascript,${encodeURIComponent(STUBS)}`,
		'--input-type=module',
		'--eval',
		source
	]
	const { stdout } = await run(process.execPath, args, {
		cwd: import.meta.dirname,
		env: { ...process.env, SIZE: size },
		maxBuffer: 16 * 1024 * 1024
	})
	return Buffer.from(stdout, 'base64')
}

test('the server never makes a key that the client makes too', async () => {
	const readClient = `
		const { loadLibrary } = await import('./library.mjs')
		const { Curve } = await loadLibrary()
		Curve.generateKeyPair()
	`
	const size = 1024 * 1024
	const [client, again, server] = await Promise.all([
		draw(readClient, size),
		draw(readClient, size),
		draw(`await import('./server.mjs')`, size)
	])
	assert.equal(client.length, size)
	assert.equal(server.length, size)
	assert(client.equals(again), 'the numbers differ from run to run')
	// at any place: one of them may have taken more numbers than the other before
	assert.equal(client.indexOf(server.subarray(0, 32)), -1)
	assert.equal(server.indexOf(client.subarray(0, 32)), -1)
})
