// Child process: build a socket with makeWASocket() from an installed baileys package and
// record the member names (and `typeof`) of the returned object, plus `sock.ev` and `sock.ws`.
//
// No network: the socket is pointed at a local TCP listener on 127.0.0.1 that accepts the
// connection and never answers the WebSocket upgrade, so the handshake never progresses.
//
// usage: node dump-socket.mjs <packageDir> <outFile>

import { writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [pkgDir, outFile] = process.argv.slice(2)

const out = payload => writeFileSync(outFile, JSON.stringify(payload))

const noopLogger = {
	level: 'silent',
	child() {
		return noopLogger
	},
	trace() {},
	debug() {},
	info() {},
	warn() {},
	error() {},
	fatal() {}
}

const memberMap = obj => {
	const members = {}
	if (obj === null || obj === undefined) return members
	// own properties first, then everything up the prototype chain (methods of classes)
	let cur = obj
	let own = true
	while (cur && cur !== Object.prototype && cur !== Function.prototype) {
		for (const key of Object.getOwnPropertyNames(cur)) {
			if (key === 'constructor' || key in members) continue
			const desc = Object.getOwnPropertyDescriptor(cur, key)
			if (desc.get || desc.set) {
				members[key] = 'accessor'
			} else if (own || typeof desc.value === 'function') {
				members[key] = desc.value === null ? 'null' : typeof desc.value
			}
		}

		cur = Object.getPrototypeOf(cur)
		own = false
	}

	return members
}

const run = async () => {
	const server = createServer(conn => {
		conn.on('error', () => {})
	})
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
	const { port } = server.address()

	// a socket that is never handed the upgrade response may still emit errors on teardown
	process.on('unhandledRejection', () => {})
	process.on('uncaughtException', () => {})

	const mod = await import(pathToFileURL(join(pkgDir, 'lib/index.js')).href)
	const makeWASocket = mod.default ?? mod.makeWASocket
	const creds = mod.initAuthCreds()
	const keys = {
		get: async () => ({}),
		set: async () => {}
	}

	const sock = makeWASocket({
		auth: { creds, keys },
		logger: noopLogger,
		waWebSocketUrl: `ws://127.0.0.1:${port}/ws/chat`,
		connectTimeoutMs: 60_000,
		markOnlineOnConnect: false,
		fireInitQueries: false,
		syncFullHistory: false
	})

	const result = {
		ok: true,
		socket: memberMap(sock),
		ev: memberMap(sock.ev),
		ws: memberMap(sock.ws)
	}

	out(result)
	try {
		await Promise.race([sock.end(undefined), new Promise(resolve => setTimeout(resolve, 500))])
	} catch {
		// teardown errors are irrelevant to the surface
	}
}

run()
	.catch(err => out({ ok: false, error: String(err?.stack || err) }))
	.finally(() => process.exit(0))
