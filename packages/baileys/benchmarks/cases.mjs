// Work that Baileys does all the time, offline and with the same input in every run.
//
// Each entry makes one case for a built library:
// - `prepare` makes new input for every run. It is not measured.
// - `run` is measured. It must throw, or let `check` throw, when the result is wrong: a broken case is not a fast one.
// - `check` and `close` run afterwards and are not measured.
import assert from 'node:assert/strict'
import { connect, OWN_LID } from './client.mjs'
import { logger } from './library.mjs'
import { makeFrameSealer } from './noise-server.mjs'
import { lidOf, makeChat, makePerson, messageNode, pnOf } from './people.mjs'

const TEXT = 'The quick brown fox jumps over the lazy dog, and then it does it once more.'
const GROUP = '120363000000000001@g.us'

const times = (count, make) => Array.from({ length: count }, (_, index) => make(index))

/** Like the real order of messages in one chat: one after the other. */
const inOrder = async (items, work) => {
	const results = []
	for (const item of items) results.push(await work(item))
	return results
}

const twenty = Array.from({ length: 20 })

const makeGroupNode = members => ({
	tag: 'iq',
	attrs: { from: GROUP, id: '1234.5678-9', type: 'result' },
	content: [
		{
			tag: 'group',
			attrs: { id: GROUP.split('@')[0], subject: 'Benchmark', creation: '1750000000', addressing_mode: 'lid' },
			content: times(members, index => ({
				tag: 'participant',
				attrs: { jid: lidOf(index), phone_number: pnOf(index), ...(index % 50 ? {} : { type: 'admin' }) }
			}))
		}
	]
})

const makeNodes = () => times(100, index => messageNode(index, Buffer.alloc(180, index)))

const makeNoise = async ({ Curve, NOISE_WA_HEADER, makeNoiseHandler }) => {
	const noise = makeNoiseHandler({ keyPair: Curve.generateKeyPair(), NOISE_HEADER: NOISE_WA_HEADER, logger })
	await noise.finishInit()
	return noise
}

const data = Buffer.from(TEXT)

/** Alice and Bob, who can also read what the other writes to the group. */
const makeGroupChat = async baileys => {
	const { alice, bob } = await makeChat(baileys, 1, 2)
	const { senderKeyDistributionMessage } = await bob.signal.encryptGroupMessage({ group: GROUP, meId: bob.lid, data })
	await alice.signal.processSenderKeyDistributionMessage({
		item: { groupId: GROUP, axolotlSenderKeyDistributionMessage: senderKeyDistributionMessage },
		authorJid: bob.lid
	})
	return { alice, bob, senderKeyDistributionMessage }
}

const appStateKey = { keyData: Buffer.alloc(32, 7) }
const appStateKeyId = Buffer.from('benchmark').toString('base64')

const encodeChanges = async ({ encodeSyncdPatch, newLTHashState }, count) => {
	const patches = []
	let state = newLTHashState()
	for (let index = 0; index < count; index++) {
		const change = {
			type: 'regular_low',
			index: ['pin_v1', lidOf(index)],
			syncAction: { pinAction: { pinned: true }, timestamp: 1_750_000_000 + index },
			apiVersion: 5,
			operation: 0
		}
		const encoded = await encodeSyncdPatch(change, appStateKeyId, state, async () => appStateKey)
		patches.push(encoded.patch)
		state = encoded.state
	}

	return patches
}

const makeSessions = (count, seed) =>
	Object.fromEntries(times(count, index => [`${90_000_000_000 + index}_1.0`, Buffer.alloc(900, seed + index)]))

const loadSessions = ({ state }, sessions) => state.keys.get('session', Object.keys(sessions))

const assertSessions = (found, sessions) => {
	assert.equal(Object.keys(found).length, Object.keys(sessions).length)
	for (const [id, session] of Object.entries(sessions)) assert(session.equals(found[id]), `session ${id} differs`)
}

export const cases = {
	'binary: encode 100 messages': ({ encodeBinaryNode }) => {
		const nodes = makeNodes()
		return {
			run: () => {
				for (const node of nodes) assert(encodeBinaryNode(node).length > 180)
			}
		}
	},

	'binary: decode 100 messages': ({ encodeBinaryNode, decodeBinaryNode }) => {
		const encoded = makeNodes().map(node => encodeBinaryNode(node))
		return {
			run: async () => {
				for (const bytes of encoded) assert.equal((await decodeBinaryNode(bytes)).content[0].content.length, 180)
			}
		}
	},

	'binary: decode a group of 500': ({ encodeBinaryNode, decodeBinaryNode }) => {
		const encoded = encodeBinaryNode(makeGroupNode(500))
		return { run: async () => assert.equal((await decodeBinaryNode(encoded)).content[0].content.length, 500) }
	},

	'noise: encrypt 100 frames': async baileys => {
		const noise = await makeNoise(baileys)
		const node = baileys.encodeBinaryNode(messageNode(1, Buffer.alloc(180, 1)))
		return {
			run: () => {
				for (let i = 0; i < 100; i++) assert(noise.encodeFrame(node).length > node.length)
			}
		}
	},

	'noise: decrypt 100 frames': async baileys => {
		const noise = await makeNoise(baileys)
		const node = baileys.encodeBinaryNode(messageNode(1, Buffer.alloc(180, 1)))
		const seal = makeFrameSealer()
		return {
			prepare: () => Buffer.concat(times(100, () => seal(node))),
			run: async frames => {
				let received = 0
				await noise.decodeFrame(frames, () => received++)
				assert.equal(received, 100)
			}
		}
	},

	'signal: encrypt 20 messages': async baileys => {
		const { alice, bob } = await makeChat(baileys, 1, 2)
		return { run: () => inOrder(twenty, () => alice.signal.encryptMessage({ jid: bob.lid, data })) }
	},

	'signal: decrypt 20 messages': async baileys => {
		const { alice, bob } = await makeChat(baileys, 1, 2)
		return {
			prepare: () => inOrder(twenty, () => bob.signal.encryptMessage({ jid: alice.lid, data })),
			run: messages =>
				inOrder(messages, async message =>
					assert(data.equals(await alice.signal.decryptMessage({ jid: bob.lid, ...message })))
				)
		}
	},

	'signal: first message of 5 contacts': async baileys => {
		const { alice } = await makeChat(baileys, 1, 2)
		let strangers = 5000
		return {
			prepare: () =>
				inOrder(twenty.slice(0, 5), async () => {
					const stranger = makePerson(baileys, strangers++)
					await stranger.signal.injectE2ESession({ jid: alice.lid, session: alice.bundle })
					const message = await stranger.signal.encryptMessage({ jid: alice.lid, data })
					assert.equal(message.type, 'pkmsg')
					return { jid: stranger.lid, ...message }
				}),
			run: messages =>
				inOrder(messages, async message => assert(data.equals(await alice.signal.decryptMessage(message))))
		}
	},

	'signal: encrypt 20 group messages': async baileys => {
		const { alice } = await makeGroupChat(baileys)
		return {
			run: () => inOrder(twenty, () => alice.signal.encryptGroupMessage({ group: GROUP, meId: alice.lid, data }))
		}
	},

	'signal: decrypt 20 group messages': async baileys => {
		const { alice, bob } = await makeGroupChat(baileys)
		return {
			prepare: () => inOrder(twenty, () => bob.signal.encryptGroupMessage({ group: GROUP, meId: bob.lid, data })),
			run: messages =>
				inOrder(messages, async ({ ciphertext: msg }) =>
					assert(data.equals(await alice.signal.decryptGroupMessage({ group: GROUP, authorJid: bob.lid, msg })))
				)
		}
	},

	'signal: group key to 64 devices': async baileys => {
		const { alice, senderKeyDistributionMessage } = await makeGroupChat(baileys)
		const members = times(64, index => makePerson(baileys, 1000 + index))
		for (const { lid, bundle } of members) await alice.signal.injectE2ESession({ jid: lid, session: bundle })
		return {
			run: async () => {
				const sent = await Promise.all(
					members.map(({ lid }) => alice.signal.encryptMessage({ jid: lid, data: senderKeyDistributionMessage }))
				)
				assert.equal(sent.length, 64)
			}
		}
	},

	/** New messages, a status for each and an unread count, held back as in a burst or while catching up. */
	'events: hold and flush 500 messages': ({ makeEventBuffer }) => ({
		prepare: () => ({
			ev: makeEventBuffer(logger),
			messages: times(500, index => ({
				key: { remoteJid: lidOf(index % 50), id: `3EB0${index}`, fromMe: index % 2 === 0 },
				messageTimestamp: 1_750_000_000 + index,
				message: { conversation: TEXT }
			}))
		}),
		run: ({ ev, messages }) => {
			let received = 0
			ev.on('messages.upsert', upsert => {
				received += upsert.messages.length
			})
			ev.buffer()
			for (const message of messages) {
				ev.emit('messages.upsert', { messages: [message], type: 'notify' })
				ev.emit('messages.update', [{ key: message.key, update: { status: 3 } }])
				ev.emit('chats.update', [{ id: message.key.remoteJid, unreadCount: 1 }])
			}

			ev.flush()
			assert.equal(received, messages.length)
		},
		check: ({ ev }) => ev.destroy()
	}),

	/** The phone numbers and LIDs of many people at once, as after opening a large group. */
	'lid-mapping: save 500 pairs': baileys => ({
		prepare: () => ({
			mapping: makePerson(baileys, 1).signal.lidMapping,
			pairs: times(500, index => ({ lid: lidOf(10_000 + index), pn: pnOf(10_000 + index) }))
		}),
		run: ({ mapping, pairs }) => mapping.storeLIDPNMappings(pairs),
		check: async ({ mapping, pairs }) => {
			for (const { lid, pn } of pairs) assert.equal(baileys.jidNormalizedUser(await mapping.getPNForLID(lid)), pn)
		}
	}),

	'app-state: encrypt 100 changes': baileys => ({
		run: async () => assert.equal((await encodeChanges(baileys, 100)).length, 100)
	}),

	/** A whole collection of synced settings, as in the first sync. */
	'app-state: read 200 changes': async baileys => {
		const patches = await encodeChanges(baileys, 200)
		const { keyId, snapshotMac: mac } = patches.at(-1)
		const records = patches.map(({ mutations }) => mutations[0].record)
		const snapshot = { version: { version: 200 }, records, keyId, mac }
		return {
			run: async () => {
				const read = await baileys.decodeSyncdSnapshot('regular_low', snapshot, async () => appStateKey, undefined)
				assert.equal(Object.keys(read.mutationMap).length, 200)
			}
		}
	},

	'sqlite: save 200 sessions': async baileys => {
		const store = await baileys.useSqliteAuthState({ dbPath: ':memory:' })
		let round = 0
		return {
			prepare: () => makeSessions(200, round++),
			run: session => store.state.keys.set({ session }),
			check: async sessions => assertSessions(await loadSessions(store, sessions), sessions)
		}
	},

	'sqlite: load 200 sessions': async baileys => {
		const store = await baileys.useSqliteAuthState({ dbPath: ':memory:' })
		const session = makeSessions(200, 0)
		await store.state.keys.set({ session })
		let found
		return {
			run: async () => {
				found = await loadSessions(store, session)
			},
			check: () => assertSessions(found, session)
		}
	},

	/** Real frames from a server on this machine, up to the event that an app gets. */
	'socket: receive 200 messages': async (baileys, server) => {
		const count = 200
		const sock = await connect(baileys, server)
		const greetings = []
		for (const { lid, bundle } of await server.call('people')) {
			await sock.signalRepository.injectE2ESession({ jid: lid, session: bundle })
			greetings.push(await sock.signalRepository.encryptMessage({ jid: lid, data: Buffer.from('hello') }))
		}

		await server.call('greet', { from: OWN_LID, greetings })
		return {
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
				await all
			},
			close: () => sock.end()
		}
	},

	/** A new group each time, so that every member needs the key. */
	'socket: send to a new group of 200': async (baileys, server) => {
		const members = times(200, index => makePerson(baileys, 1000 + index))
		const participants = members.map(({ lid, pn }) => ({ id: lid, phoneNumber: pn, admin: null }))
		const sock = await connect(baileys, server, {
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
			prepare: round => `${120363000000000000n + BigInt(round)}@g.us`,
			run: group => sock.sendMessage(group, { text: 'hello' }),
			close: () => sock.end()
		}
	}
}
