/**
 * Prints the live memory of a socket as JSON. Run by session-memory.test.ts in its own process, because it needs
 * `--expose-gc` and a heap no other test writes to. The first argument is a local WebSocket server that never answers.
 */
import makeWASocket, { initAuthCreds, makeCacheableSignalKeyStore } from '../../index'
import type { SignalKeyStore } from '../../Types'
import type { ILogger } from '../../Utils/logger'

const SOCKETS = 20
const url = process.argv[2]!

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

const noop = () => {}

const logger: ILogger = {
	level: 'silent',
	child: () => logger,
	trace: noop,
	debug: noop,
	info: noop,
	warn: noop,
	error: noop
}

/** Keeps nothing, so only what Baileys itself holds is measured */
const emptyStore: SignalKeyStore = { get: async () => ({}), set: async () => {} }

const liveBytes = async () => {
	for (let i = 0; i < 3; i++) {
		globalThis.gc!()
		await sleep(30)
	}

	const { heapUsed, arrayBuffers } = process.memoryUsage()
	return heapUsed + arrayBuffers
}

const sockets: ReturnType<typeof makeWASocket>[] = []

const openSockets = async (count: number) => {
	for (let i = 0; i < count; i++) {
		const keys = makeCacheableSignalKeyStore(emptyStore, logger)
		sockets.push(makeWASocket({ auth: { creds: initAuthCreds(), keys }, logger, waWebSocketUrl: url }))
	}

	while (!sockets.every(sock => sock.ws.isOpen)) {
		await sleep(10)
	}

	await sleep(200)
}

// code, shapes and module state are allocated by the first sockets
await openSockets(2)
const start = await liveBytes()
await openSockets(SOCKETS)
const opened = await liveBytes()

process.stdout.write(JSON.stringify({ socketKB: Math.round((opened - start) / SOCKETS / 1024) }), () => process.exit())
