// Measures one built checkout in a process of its own and prints the numbers as JSON:
//   node --expose-gc benchmarks/measure.mjs memory|blocks <packages/baileys of the checkout>
// compare.mjs runs this for the base and for the pull request.
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { appStateCase, eventBufferCase, lidMappingCase, sqliteWriteCase } from './cases.mjs'
import { loadLibrary, logger, OWN_PACKAGE } from './library.mjs'
import { lidOf, makePerson, memoryStore, pnOf } from './people.mjs'

const [, , scenario, packageDir = OWN_PACKAGE] = process.argv
const { baileys } = await loadLibrary(packageDir)

const OWN_LID = lidOf(0).replace('@', ':1@')

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** The same server code answers both checkouts. */
const startServer = async () => {
	const server = fork(fileURLToPath(new URL('server.mjs', import.meta.url)), [OWN_PACKAGE], {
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
	return { url, root, call, process: server }
}

const connect = async (server, options) => {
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

const usedKilobytes = async () => {
	for (let i = 0; i < 4; i++) {
		globalThis.gc()
		await sleep(50)
	}

	const { heapUsed, external } = process.memoryUsage()
	return (heapUsed + external) / 1024
}

const measureMemory = async server => {
	const connections = []
	const open = async count => {
		for (let i = 0; i < count; i++) connections.push(await connect(server))
		await sleep(500)
	}

	// the first connections also load code that all of them share
	await open(5)
	const before = await usedKilobytes()
	await open(40)
	return { 'memory per idle connection': ((await usedKilobytes()) - before) / 40 }
}

/** How long the event loop was kept busy without a break while `work` ran, in milliseconds. */
const longestBlock = async work => {
	let running = true
	let longest = 0
	let last = performance.now()
	const turn = () => {
		const now = performance.now()
		longest = Math.max(longest, now - last)
		last = now
		if (running) setImmediate(turn)
	}

	setImmediate(turn)
	await work()
	// the turn that ended the work counts too
	await new Promise(resolve => setImmediate(resolve))
	running = false
	return longest
}

/** The shortest of several rounds: whatever else the machine does only ever makes a block longer. */
const bestBlock = async ({ prepare, run }, rounds = 6) => {
	const blocks = []
	for (let round = 0; round < rounds; round++) {
		const input = await prepare?.(round)
		globalThis.gc()
		await sleep(20)
		blocks.push(await longestBlock(() => run(input)))
	}

	// the first round compiles the code
	return Math.min(...blocks.slice(1))
}

const receiveCase = async (server, sock) => {
	const count = 500
	const greetings = []
	for (const { lid, bundle } of await server.call('people')) {
		await sock.signalRepository.injectE2ESession({ jid: lid, session: bundle })
		greetings.push(await sock.signalRepository.encryptMessage({ jid: lid, data: Buffer.from('hello') }))
	}

	await server.call('greet', { from: OWN_LID, greetings })
	return {
		name: `receive ${count} messages at once`,
		prepare: round => server.call('prepare', { to: OWN_LID, count, first: round * count }),
		run: async () => {
			let received = 0
			const all = new Promise(resolve => {
				sock.ev.on('messages.upsert', function listen({ messages }) {
					received += messages.filter(({ message }) => message?.conversation).length
					if (received < count) return
					sock.ev.off('messages.upsert', listen)
					resolve()
				})
			})
			await server.call('burst')
			await Promise.race([all, sleep(20_000).then(() => assert.fail(`received ${received} of ${count} messages`))])
		}
	}
}

const groupSendCase = async (sock, members) => {
	for (const { lid, bundle } of members) await sock.signalRepository.injectE2ESession({ jid: lid, session: bundle })
	return {
		name: `send to a new group with ${members.length} members`,
		// a new group each time, so that every member needs the key
		prepare: round => `${120363000000000000n + BigInt(round)}@g.us`,
		run: group => sock.sendMessage(group, { text: 'hello' })
	}
}

const measureBlocks = async server => {
	const results = {}
	const measure = async ({ name, ...work }) => {
		results[`block: ${name}`] = await bestBlock(work)
	}

	const members = Array.from({ length: 500 }, (_, index) => makePerson(baileys, 1000 + index))
	const participants = members.map(({ lid, pn }) => ({ id: lid, phoneNumber: pn, admin: null }))
	const sock = await connect(server, {
		cachedGroupMetadata: async id => ({ id, addressingMode: 'lid', participants }),
		// everyone has only their phone
		userDevicesCache: {
			get: key => [{ ...baileys.jidDecode(key), device: 0 }],
			set: () => {},
			del: () => {},
			flushAll: () => {}
		}
	})
	await measure(await receiveCase(server, sock))
	await measure(await groupSendCase(sock, members))
	await measure(eventBufferCase(baileys, 500))
	await measure(lidMappingCase(baileys, 2000))
	await measure(await appStateCase(baileys, 1000))
	await measure(await sqliteWriteCase(baileys, 1000))
	return results
}

const server = await startServer()
const results = await (scenario === 'memory' ? measureMemory : measureBlocks)(server)
server.process.disconnect()
process.stdout.write(JSON.stringify(results), () => process.exit(0))
