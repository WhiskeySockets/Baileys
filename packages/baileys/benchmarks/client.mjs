// A real socket of the measured library, signed in to the server of these benchmarks.
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { logger } from './library.mjs'
import { lidOf, memoryStore, pnOf } from './people.mjs'

export const OWN_LID = lidOf(0).replace('@', ':1@')

export const startServer = async () => {
	const server = fork(fileURLToPath(new URL('server.mjs', import.meta.url)), [], {
		serialization: 'advanced',
		execArgv: []
	})
	const [{ url, root }] = await once(server, 'message')
	let lastId = 0
	const waiting = new Map()
	server.on('message', ({ id, result }) => {
		waiting.get(id)(result)
		waiting.delete(id)
	})
	const call = (command, options) =>
		new Promise(resolve => {
			waiting.set(++lastId, resolve)
			server.send({ id: lastId, command, ...options })
		})
	return { url, root, call, stop: () => server.disconnect() }
}

export const connect = async (baileys, server, options) => {
	const creds = baileys.initAuthCreds()
	creds.me = { id: `${pnOf(0).split('@')[0]}:1@s.whatsapp.net`, lid: OWN_LID, name: 'Benchmark' }
	// an account that has finished its first sync doesn't wait for its history
	creds.accountSyncCounter = 1
	const sock = baileys.default({
		auth: { creds, keys: baileys.makeCacheableSignalKeyStore(memoryStore(), logger) },
		logger,
		waWebSocketUrl: server.url,
		noiseCertificateRoot: { publicKey: server.root },
		...options
	})
	await new Promise((resolve, reject) => {
		sock.ev.on('connection.update', ({ connection, lastDisconnect }) => {
			if (connection === 'open') resolve()
			if (connection === 'close') reject(lastDisconnect?.error ?? new Error('the connection closed'))
		})
	})
	return sock
}
