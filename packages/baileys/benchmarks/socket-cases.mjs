// Whole connections of the measured library: real frames from the server on this machine, up to the event that an app gets.
// Those with `SQLite` keep their keys the way an app does, in a file with the released `useSqliteAuthState`.
import assert from 'node:assert/strict'
import { befriend, collectTexts, receive, signIn, waitFor } from './client.mjs'
import { bundleOf, FIRST_PERSON, groupOf, inOrder, lidOf, makePerson, times } from './people.mjs'

const SQLITE = { store: 'sqlite' }

const textsOf = (first, count) => times(count, index => `message ${first + index}`)
const assertSame = (texts, expected) => assert.deepEqual(texts.toSorted(), expected.toSorted())

/** @param prepare - makes the messages of a round, which are then sent all at once */
const receiving = (client, server, count, prepare) => {
	const { index: account, file, close } = client
	let texts
	return {
		file,
		prepare: async round => {
			await prepare({ account, to: client.lid, count, first: round * count, round })
			return textsOf(round * count, count)
		},
		run: async () => {
			texts = []
			const all = receive(client.sock, count, texts)
			await server.call('burst', { account })
			await all
		},
		check: expected => assertSame(texts, expected),
		close
	}
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const countSecrets = async ({ keys }) => (await Array.fromAsync(keys.listIds('message-secret'))).length

const receiveMessages = async (baileys, server, count, { store, group, secrets } = {}) => {
	const client = await signIn(baileys, server, { store })
	await befriend(client, server)
	for (const { lid, key } of group ? await server.call('groupKeys', { group, count: 20 }) : []) {
		const item = { groupId: group, axolotlSenderKeyDistributionMessage: key }
		await client.sock.signalRepository.processSenderKeyDistributionMessage({ item, authorJid: lid })
	}

	const receiver = receiving(client, server, count, options => server.call('prepare', { ...options, group, secrets }))
	let expectedSecrets = 0
	return {
		...receiver,
		check: async texts => {
			receiver.check(texts)
			if (!secrets) return
			expectedSecrets += count
			// they are saved after the app has got the message
			for (let i = 0; i < 100 && (await countSecrets(client)) < expectedSecrets; i++) await sleep(10)
			assert.equal(await countSecrets(client), expectedSecrets)
		}
	}
}

/** Everyone writes for the first time, so each message starts a session. */
const receiveStrangers = async (baileys, server, count) => {
	const client = await signIn(baileys, server, SQLITE)
	return receiving(client, server, count, async options => {
		const from = 100_000 + options.first
		await server.call('meet', { to: client.lid, bundle: bundleOf(baileys, client.creds), first: from, count })
		await server.call('prepare', { ...options, from, senders: count })
	})
}

/** The connection is lost after half of the waiting messages, before the app has got them. The app connects again. */
const reconnect = async (baileys, server, count) => {
	const client = await signIn(baileys, server, SQLITE)
	const { index: account, lid: to, file, close } = client
	await befriend(client, server)
	let texts
	return {
		file,
		prepare: async round => {
			await server.call('prepare', { account, to, count, first: round * count })
			await server.call('hold', { account, parts: 2 })
			await client.sock.end()
			return textsOf(round * count, count)
		},
		run: () =>
			new Promise(resolve => {
				texts = []
				const open = () => {
					const sock = client.connect()
					void collectTexts(sock, count, texts).then(resolve)
					sock.ev.on('connection.update', ({ connection }) => {
						if (connection === 'close' && texts.length < count) open()
					})
				}

				open()
			}),
		check: expected => assertSame(texts, expected),
		close
	}
}

const sendMessages = async (baileys, server, count, toWhom) => {
	const client = await signIn(baileys, server, SQLITE)
	const { sock, index: account, lid: from, file, close } = client
	return {
		file,
		prepare: round => times(count, index => ({ to: toWhom(index, round), text: `message ${round * count + index}` })),
		run: messages => inOrder(messages, ({ to, text }) => sock.sendMessage(to, { text })),
		check: async messages =>
			assert.deepEqual(
				await server.call('read', { account, count, from }),
				messages.map(({ text }) => text)
			),
		close
	}
}

const download = (baileys, sock, message) =>
	baileys.downloadMediaMessage(message, 'buffer', { host: sock.getMediaHost() })

export const socketCases = {
	'socket: receive 100 messages': (...on) => receiveMessages(...on, 100),
	'socket: receive 100 messages (SQLite)': (...on) => receiveMessages(...on, 100, SQLITE),
	'socket: receive 100 messages with a secret (SQLite)': (...on) =>
		receiveMessages(...on, 100, { ...SQLITE, secrets: true }),
	'socket: receive 100 group messages (SQLite)': (...on) =>
		receiveMessages(...on, 100, { ...SQLITE, group: groupOf(100) }),
	'socket: receive first messages of 50 people (SQLite)': (...on) => receiveStrangers(...on, 50),
	'socket: reconnect after 50 of 100 waiting messages (SQLite)': (...on) => reconnect(...on, 100),
	'socket: send 20 messages (SQLite)': (...on) => sendMessages(...on, 20, index => lidOf(FIRST_PERSON + index)),
	'socket: send first messages to 20 people (SQLite)': (...on) =>
		sendMessages(...on, 20, (index, round) => lidOf(10_000 + round * 20 + index)),
	'socket: send 20 messages to a known group (SQLite)': (...on) => sendMessages(...on, 20, () => groupOf(100)),
	'socket: send to a new group of 100 (SQLite)': (...on) => sendMessages(...on, 1, (_, round) => groupOf(100, round)),

	/** A new group each time, so that every member needs the key. */
	'socket: send to a new group of 100': async (baileys, server) => {
		const members = times(100, index => makePerson(baileys, 1000 + index))
		const participants = members.map(({ lid, pn }) => ({ id: lid, phoneNumber: pn, admin: null }))
		const {
			sock,
			index: account,
			close
		} = await signIn(baileys, server, {
			cachedGroupMetadata: async id => ({ id, addressingMode: 'lid', participants }),
			// everyone has only their phone
			userDevicesCache: {
				get: key => [{ ...baileys.jidDecode(key), device: 0 }],
				set: () => {},
				del: () => {},
				flushAll: () => {}
			}
		})
		for (const { lid, bundle } of members) await sock.signalRepository.injectE2ESession({ jid: lid, session: bundle })
		return {
			prepare: round => groupOf(100, round),
			run: group => sock.sendMessage(group, { text: 'hello' }),
			check: async () => assert.deepEqual(await server.call('recipients', { account, count: 1 }), [100]),
			close
		}
	},

	/** Large groups that the account has just joined. */
	'socket: read the members of 4 groups of 500 (SQLite)': async (baileys, server) => {
		const { sock, file, close } = await signIn(baileys, server, SQLITE)
		let found
		return {
			file,
			prepare: round => times(4, index => groupOf(500, round * 4 + index)),
			run: async groups => {
				found = await inOrder(groups, group => sock.groupMetadata(group))
			},
			check: groups =>
				assert.deepEqual(
					found.map(({ id, participants }) => [id, participants.length]),
					groups.map(id => [id, 500])
				),
			close
		}
	},

	/** Chats that the phone sends after pairing, with a secret in every message. */
	'socket: sync 50 chats with 1000 messages (SQLite)': async (baileys, server) => {
		const { sock, index: account, lid: to, creds, file, close } = await signIn(baileys, server, SQLITE)
		let found
		return {
			file,
			prepare: round =>
				server.call('prepareHistory', {
					account,
					to,
					bundle: bundleOf(baileys, creds),
					round,
					chats: 50,
					messages: 20
				}),
			run: async () => {
				const synced = new Promise(resolve => {
					sock.ev.on('messaging-history.set', function listen(history) {
						sock.ev.off('messaging-history.set', listen)
						resolve(history)
					})
				})
				await server.call('burst', { account })
				found = await waitFor(sock, synced, () => 'no history')
			},
			check: () => assert.deepEqual([found.chats.length, found.messages.length], [50, 1000]),
			close
		}
	},

	'media: send a file of 4 MB': async (baileys, server) => {
		const { sock, close } = await signIn(baileys, server)
		const document = Buffer.alloc(4 * 1024 * 1024, 'benchmark')
		let sent
		return {
			run: async () => {
				sent = await sock.sendMessage(lidOf(FIRST_PERSON), { document, mimetype: 'application/pdf', fileName: 'a.pdf' })
			},
			check: async () => assert(document.equals(await download(baileys, sock, sent))),
			close
		}
	},

	'media: download a file of 4 MB': async (baileys, server) => {
		const { sock, close } = await signIn(baileys, server)
		const document = Buffer.alloc(4 * 1024 * 1024, 'benchmark')
		const sent = await sock.sendMessage(lidOf(FIRST_PERSON), {
			document,
			mimetype: 'application/pdf',
			fileName: 'a.pdf'
		})
		let file
		return {
			run: async () => {
				file = await download(baileys, sock, sent)
			},
			check: () => assert(document.equals(file)),
			close
		}
	}
}
