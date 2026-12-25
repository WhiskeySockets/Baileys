// Work that Baileys does all the time, without a network and with the same input in every run.
//
// A case has a `run` that is measured, and a `prepare` that makes new input for each run and is not measured.
// `run` throws when the result is wrong, so that a broken case is never reported as a fast one.
import assert from 'node:assert/strict'
import { logger } from './library.mjs'
import { makeFrameSealer } from './noise-server.mjs'
import { lidOf, makeChat, makePerson, pnOf } from './people.mjs'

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

export const messageNode = (index, ciphertext) => ({
	tag: 'message',
	attrs: {
		from: lidOf(index % 20),
		type: 'text',
		id: `3EB0${index.toString(16).toUpperCase().padStart(18, '0')}`,
		t: String(1_750_000_000 + index),
		notify: 'Benchmark',
		sender_pn: pnOf(index % 20),
		addressing_mode: 'lid'
	},
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: ciphertext }]
})

const groupNode = members => ({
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

const binaryCases = ({ encodeBinaryNode, decodeBinaryNode }) => {
	const messages = times(100, index => messageNode(index, Buffer.alloc(180, index)))
	const encodedMessages = messages.map(node => encodeBinaryNode(node))
	const group = groupNode(500)
	const encodedGroup = encodeBinaryNode(group)
	return [
		{
			name: 'binary: encode 100 message nodes',
			run: () => {
				for (const node of messages) assert(encodeBinaryNode(node).length > 180)
			}
		},
		{
			name: 'binary: decode 100 message nodes',
			run: async () => {
				for (const data of encodedMessages) assert.equal((await decodeBinaryNode(data)).tag, 'message')
			}
		},
		{
			name: 'binary: decode a group with 500 members',
			run: async () => assert.equal((await decodeBinaryNode(encodedGroup)).content[0].content.length, 500)
		}
	]
}

const noiseCases = async ({ Curve, NOISE_WA_HEADER, encodeBinaryNode, makeNoiseHandler }) => {
	const noise = makeNoiseHandler({ keyPair: Curve.generateKeyPair(), NOISE_HEADER: NOISE_WA_HEADER, logger })
	await noise.finishInit()
	const node = encodeBinaryNode(messageNode(1, Buffer.alloc(180, 1)))
	const seal = makeFrameSealer()
	return [
		{
			name: 'noise: encrypt 100 frames',
			run: () => {
				for (let i = 0; i < 100; i++) assert(noise.encodeFrame(node).length > node.length)
			}
		},
		{
			name: 'noise: decrypt and decode 100 frames',
			prepare: () => Buffer.concat(times(100, () => seal(node))),
			run: async frames => {
				let received = 0
				await noise.decodeFrame(frames, () => received++)
				assert.equal(received, 100)
			}
		}
	]
}

const signalCases = async baileys => {
	const { alice, bob } = await makeChat(baileys, 1, 2)
	const data = Buffer.from(TEXT)
	// Bob writes what is decrypted: if Alice did, her messages from the encryption case would have to be skipped first
	const { senderKeyDistributionMessage } = await bob.signal.encryptGroupMessage({ group: GROUP, meId: bob.lid, data })
	await alice.signal.processSenderKeyDistributionMessage({
		item: { groupId: GROUP, axolotlSenderKeyDistributionMessage: senderKeyDistributionMessage },
		authorJid: bob.lid
	})

	const members = times(64, index => makePerson(baileys, 1000 + index))
	for (const member of members) await alice.signal.injectE2ESession({ jid: member.lid, session: member.bundle })
	let strangers = 5000

	return [
		{
			name: 'signal: encrypt 20 direct messages',
			run: () => inOrder(twenty, () => alice.signal.encryptMessage({ jid: bob.lid, data }))
		},
		{
			name: 'signal: decrypt 20 direct messages',
			prepare: () => inOrder(twenty, () => bob.signal.encryptMessage({ jid: alice.lid, data })),
			run: messages =>
				inOrder(messages, async message => {
					const plaintext = await alice.signal.decryptMessage({ jid: bob.lid, ...message })
					assert.equal(plaintext.length, data.length)
				})
		},
		{
			name: 'signal: decrypt the first message of 5 new contacts',
			prepare: () =>
				inOrder(twenty.slice(0, 5), async () => {
					const stranger = makePerson(baileys, strangers++)
					await stranger.signal.injectE2ESession({ jid: alice.lid, session: alice.bundle })
					const message = await stranger.signal.encryptMessage({ jid: alice.lid, data })
					assert.equal(message.type, 'pkmsg')
					return { jid: stranger.lid, ...message }
				}),
			run: messages =>
				inOrder(messages, async message =>
					assert.equal((await alice.signal.decryptMessage(message)).length, data.length)
				)
		},
		{
			name: 'signal: encrypt 20 group messages',
			run: () => inOrder(twenty, () => alice.signal.encryptGroupMessage({ group: GROUP, meId: alice.lid, data }))
		},
		{
			name: 'signal: decrypt 20 group messages',
			prepare: () => inOrder(twenty, () => bob.signal.encryptGroupMessage({ group: GROUP, meId: bob.lid, data })),
			run: messages =>
				inOrder(messages, async ({ ciphertext }) => {
					const plaintext = await alice.signal.decryptGroupMessage({
						group: GROUP,
						authorJid: bob.lid,
						msg: ciphertext
					})
					assert.equal(plaintext.length, data.length)
				})
		},
		{
			name: 'signal: send a group key to 64 devices',
			run: async () => {
				const sent = await Promise.all(
					members.map(({ lid }) => alice.signal.encryptMessage({ jid: lid, data: senderKeyDistributionMessage }))
				)
				assert.equal(sent.length, 64)
			}
		}
	]
}

/** Holds back `count` new messages and a status update for each, as in a burst or while catching up. */
export const eventBufferCase = ({ makeEventBuffer }, count) => ({
	name: `events: hold and flush ${count} messages`,
	prepare: () => {
		const ev = makeEventBuffer(logger)
		const messages = times(count, index => ({
			key: { remoteJid: lidOf(index % 50), id: `3EB0${index}`, fromMe: index % 2 === 0 },
			messageTimestamp: 1_750_000_000 + index,
			message: { conversation: TEXT }
		}))
		return { ev, messages }
	},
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
		ev.destroy()
	}
})

/** Saves the phone number and LID of many people at once, as after opening a large group. */
export const lidMappingCase = (baileys, count) => ({
	name: `lid-mapping: save ${count} pairs`,
	prepare: () => ({
		mapping: makePerson(baileys, 1).signal.lidMapping,
		pairs: times(count, index => ({ lid: lidOf(10_000 + index), pn: pnOf(10_000 + index) }))
	}),
	run: async ({ mapping, pairs }) => {
		await mapping.storeLIDPNMappings(pairs)
		assert((await mapping.getPNForLID(pairs[0].lid)).startsWith(pairs[0].pn.split('@')[0]))
	}
})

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

/** Reads a whole collection of synced settings, as in the first sync. */
export const appStateCase = async (baileys, count) => {
	const patches = await encodeChanges(baileys, count)
	const { keyId, snapshotMac } = patches.at(-1)
	const snapshot = {
		version: { version: count },
		records: patches.map(({ mutations }) => mutations[0].record),
		keyId,
		mac: snapshotMac
	}
	return {
		name: `app-state: read ${count} changes`,
		run: async () => {
			const read = await baileys.decodeSyncdSnapshot('regular_low', snapshot, async () => appStateKey, undefined)
			assert.equal(Object.keys(read.mutationMap).length, count)
		}
	}
}

const sessionRows = (count, seed) =>
	Object.fromEntries(times(count, index => [`${90_000_000_000 + index}_1.0`, Buffer.alloc(900, seed + index)]))

/** Saves many sessions at once in the SQLite store. */
export const sqliteWriteCase = async (baileys, count) => {
	const { state } = await baileys.useSqliteAuthState({ dbPath: ':memory:' })
	let round = 0
	return {
		name: `sqlite: save ${count} sessions`,
		prepare: () => sessionRows(count, round++),
		run: session => state.keys.set({ session })
	}
}

const sqliteReadCase = async (baileys, count) => {
	const { state } = await baileys.useSqliteAuthState({ dbPath: ':memory:' })
	const session = sessionRows(count, 0)
	await state.keys.set({ session })
	return {
		name: `sqlite: load ${count} sessions`,
		run: async () => {
			const found = await state.keys.get('session', Object.keys(session))
			assert.equal(Object.keys(found).length, count)
		}
	}
}

/** The cases for CodSpeed. */
export const cpuCases = async baileys => [
	...binaryCases(baileys),
	...(await noiseCases(baileys)),
	...(await signalCases(baileys)),
	eventBufferCase(baileys, 200),
	lidMappingCase(baileys, 500),
	{
		name: 'app-state: encrypt 100 changes',
		run: async () => assert.equal((await encodeChanges(baileys, 100)).length, 100)
	},
	await appStateCase(baileys, 200),
	await sqliteWriteCase(baileys, 100),
	await sqliteReadCase(baileys, 500)
]
