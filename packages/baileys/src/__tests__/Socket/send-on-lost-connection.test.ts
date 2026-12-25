import P from 'pino'
import { Worker } from 'worker_threads'
import makeWASocket from '../../Socket'
import { initAuthCreds } from '../../Utils/auth-utils'

/** A WebSocket server in its own thread, so it can close a connection while this one is busy. */
const SERVER = `
const { createHash } = require('crypto')
const { createServer } = require('http')
const { parentPort, workerData } = require('worker_threads')
let connection
let received = 0
const server = createServer()
server.on('upgrade', (req, socket) => {
	connection = socket
	socket.on('error', () => {})
	socket.on('data', data => (received += data.length))
	const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
	socket.write('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: ' + accept + '\\r\\n\\r\\n')
})
server.listen(0, '127.0.0.1', () => parentPort.postMessage({ port: server.address().port }))
parentPort.on('message', what => {
	if (what === 'count') return parentPort.postMessage({ received })
	connection.destroy()
	setTimeout(() => {
		Atomics.store(workerData, 0, 1)
		Atomics.notify(workerData, 0)
	}, 50)
})
`

const setup = async () => {
	const flag = new Int32Array(new SharedArrayBuffer(4))
	const server = new Worker(SERVER, { eval: true, workerData: flag })
	const next = <T>() => new Promise<T>(resolve => server.once('message', resolve))
	const { port } = await next<{ port: number }>()
	const sock = makeWASocket({
		auth: {
			creds: initAuthCreds(),
			keys: { get: async () => ({}), set: async () => {} }
		},
		logger: P({ level: 'silent' }),
		waWebSocketUrl: `ws://127.0.0.1:${port}/`
	})
	sock.ev.on('connection.update', () => {})
	await sock.waitForSocketOpen()
	// let the first handshake message leave, so it is not among the ones checked here
	await new Promise(resolve => setTimeout(resolve, 100))
	return {
		sock,
		/** closes the connection on the server and returns once that is done, without letting this thread notice */
		cutUnnoticed: () => {
			server.postMessage('cut')
			Atomics.wait(flag, 0, 0, 5000)
		},
		pause: (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
		received: async () => {
			server.postMessage('count')
			return (await next<{ received: number }>()).received
		},
		close: async () => {
			await sock.end(undefined)
			await server.terminate()
		}
	}
}

describe('sending on a lost connection', () => {
	it('still resolves, but the connection counts as lost once the write is done', async () => {
		const { sock, cutUnnoticed, pause, received, close } = await setup()
		try {
			const before = await received()
			const write = () => sock.sendRawMessage(new Uint8Array(100)).then(() => sock.ws.hasFailed)
			cutUnnoticed()
			const sends = [write()]
			// the answer to the first write tells the system that the connection is gone
			pause(50)
			sends.push(write(), write())
			const results = await Promise.allSettled(sends)

			expect(await received()).toBe(before)
			// Bun reports the first write as done before anything shows that the connection is gone
			expect(results[0]).toEqual({ status: 'fulfilled', value: !process.versions.bun })
			// the others either fail as before, or are found to be lost
			for (const result of results.slice(1)) {
				if (result.status === 'fulfilled') expect(result.value).toBe(true)
			}
		} finally {
			await close()
		}
	})

	it('does not count as lost when this side closes the connection right after the write', async () => {
		const { sock, received, close } = await setup()
		try {
			const before = await received()
			const send = sock.sendRawMessage(new Uint8Array(100)).then(() => sock.ws.hasFailed)
			void sock.end(undefined)
			await expect(send).resolves.toBe(false)
			await new Promise(resolve => setTimeout(resolve, 100))
			expect(await received()).toBeGreaterThan(before)
		} finally {
			await close()
		}
	})
})
