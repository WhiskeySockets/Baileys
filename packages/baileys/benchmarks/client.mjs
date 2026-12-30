// A real socket of the measured library, signed in to the server of these benchmarks.
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { logger } from './library.mjs'
import { lidOf, memoryStore, pnOf } from './people.mjs'
import { openAccount } from './sqlite.mjs'

/** The files of this machine's server have a certificate that nobody else signed. */
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'

export const startServer = async () => {
	const server = fork(fileURLToPath(new URL('server.mjs', import.meta.url)), [], {
		serialization: 'advanced',
		execArgv: []
	})
	const failure = once(server, 'exit').then(() => {
		throw new Error('the server did not start. It needs openssl.')
	})
	const [{ url, root }] = await Promise.race([once(server, 'message'), failure])
	// from here on it ends with the benchmark
	failure.catch(() => {})
	let lastId = 0
	const waiting = new Map()
	server.on('exit', () => {
		for (const { reject } of waiting.values()) reject(new Error('the server has stopped'))
	})
	server.on('message', ({ id, result, error }) => {
		const { resolve, reject } = waiting.get(id)
		waiting.delete(id)
		if (error) reject(new Error(error))
		else resolve(result)
	})
	const call = (command, options) =>
		new Promise((resolve, reject) => {
			waiting.set(++lastId, { resolve, reject })
			server.send({ id: lastId, command, ...options })
		})
	return { url, root, call, stop: () => server.disconnect() }
}

/** Waits until a connection is open and has everything that waited for the account. */
const isReady = sock =>
	new Promise((resolve, reject) => {
		let open = false
		let drained = false
		const listen = ({ connection, receivedPendingNotifications, lastDisconnect }) => {
			if (connection === 'open') open = true
			if (receivedPendingNotifications) drained = true
			if (connection !== 'close' && !(open && drained)) return
			sock.ev.off('connection.update', listen)
			if (connection === 'close') reject(lastDisconnect?.error ?? new Error('the connection closed'))
			else resolve()
		}

		sock.ev.on('connection.update', listen)
	})

let lastAccount = 50_000

/**
 * A new account with an open connection.
 *
 * @param store - `sqlite` for a file on the disk, as an app has it; without it, a store in memory
 */
export const signIn = async (baileys, server, { store, ...options } = {}) => {
	const index = ++lastAccount
	const file = store === 'sqlite' ? await openAccount(baileys) : undefined
	const creds = file?.state.creds ?? baileys.initAuthCreds()
	const lid = lidOf(index).replace('@', ':1@')
	creds.me = { id: pnOf(index).replace('@', ':1@'), lid, name: 'Benchmark' }
	// an account that has finished its first sync doesn't wait for its history
	creds.accountSyncCounter = 1
	await file?.saveCreds()
	const keys = file?.state.keys ?? memoryStore()
	/** Starts a new connection, like an app does after the last one was lost: only the store knows what happened before. */
	const connect = () => {
		const sock = baileys.default({
			auth: { creds, keys: baileys.makeCacheableSignalKeyStore(keys, logger) },
			logger,
			waWebSocketUrl: server.url,
			noiseCertificateRoot: { publicKey: server.root },
			// on a slow machine these timers would add work to some runs, or end a connection that works
			connectTimeoutMs: 120_000,
			keepAliveIntervalMs: 3_600_000,
			...options
		})
		if (file) sock.ev.on('creds.update', file.saveCreds)
		client.sock = sock
		return sock
	}

	const close = async () => {
		await client.sock.end()
		file?.close()
		file?.remove()
	}

	const client = { index, lid, creds, keys, file: file?.path, connect, close }
	await isReady(connect())
	return client
}

/** Lets `count` people write to the account, without the pre-key messages that start a session. */
export const befriend = async ({ sock, lid }, server, count = 20) => {
	const people = await server.call('people', { count })
	const greetings = []
	for (const { lid, bundle } of people) {
		await sock.signalRepository.injectE2ESession({ jid: lid, session: bundle })
		greetings.push(await sock.signalRepository.encryptMessage({ jid: lid, data: Buffer.from('hello') }))
	}

	await server.call('greet', { from: lid, greetings })
	return people
}

/** Under valgrind it takes a few seconds. */
const LONGEST_WAIT = 200_000

/**
 * Waits for something from the server. It fails if that never comes, or if the connection closes first.
 *
 * @param soFar - tells what has arrived already
 */
export const waitFor = async (sock, waiting, soFar) => {
	let listen
	let timer
	const failed = new Promise((_, reject) => {
		const fail = reason => reject(new Error(`${reason}, with ${soFar()}`))
		listen = ({ connection, lastDisconnect }) => {
			if (connection === 'close') fail(lastDisconnect?.error?.message ?? 'the connection closed')
		}

		timer = setTimeout(() => fail(`nothing more came in ${LONGEST_WAIT / 1000} s`), LONGEST_WAIT)
	})
	sock.ev.on('connection.update', listen)
	try {
		return await Promise.race([waiting, failed])
	} finally {
		clearTimeout(timer)
		sock.ev.off('connection.update', listen)
	}
}

/** Resolves with the texts once an app has got `count` messages. */
export const collectTexts = (sock, count, texts = []) =>
	new Promise(resolve => {
		sock.ev.on('messages.upsert', function listen({ messages }) {
			for (const { message } of messages) if (message?.conversation) texts.push(message.conversation)
			if (texts.length < count) return
			sock.ev.off('messages.upsert', listen)
			resolve(texts)
		})
	})

export const receive = (sock, count, texts = []) =>
	waitFor(sock, collectTexts(sock, count, texts), () => `${texts.length} of ${count} messages`)
