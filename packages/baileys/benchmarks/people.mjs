// Accounts with real Signal keys, for both ends of a conversation.
import { logger } from './library.mjs'

export const times = (count, make = index => index) => Array.from({ length: count }, (_, index) => make(index))

/** Like the real order of messages in one chat: one after the other. */
export const inOrder = async (items, work) => {
	const results = []
	for (const item of items) results.push(await work(item))
	return results
}

/** How often the library read from or wrote to a key store. */
export const store = { calls: 0 }

/** A key store in memory, so that no disk is measured. */
export const memoryStore = () => {
	const rows = {}
	return {
		get: async (type, ids) => {
			store.calls++
			const found = {}
			for (const id of ids) {
				const value = rows[type]?.[id]
				if (value !== undefined) found[id] = value
			}

			return found
		},
		set: async data => {
			store.calls++
			for (const [type, values] of Object.entries(data)) {
				rows[type] ??= {}
				for (const [id, value] of Object.entries(values)) {
					if (value === null) delete rows[type][id]
					else rows[type][id] = value
				}
			}
		}
	}
}

export const lidOf = index => `${90_000_000_000 + index}@lid`
export const pnOf = index => `${15_550_000_000 + index}@s.whatsapp.net`
/** The number behind a phone number or a LID. */
export const indexOf = jid => {
	const user = Number(/^\d+/.exec(jid)[0])
	return user - (/@lid$/.test(jid) ? 90_000_000_000 : 15_550_000_000)
}

/** The first of the people that the server plays. */
export const FIRST_PERSON = 100

/** A group whose ID says who is in it, so that the server can answer for any group. Each `index` has other members. */
export const groupOf = (members, index = 0) =>
	`1203630${String(members).padStart(5, '0')}${String(index).padStart(6, '0')}@g.us`

/** Everyone in such a group but the account itself. */
export const membersOf = group => {
	const members = Number(group.slice(7, 12)) - 1
	const first = FIRST_PERSON + Number(group.slice(12, 18)) * members
	return times(members, index => first + index)
}

/** The server's description of a group. */
export const groupNode = (jid, members) => ({
	tag: 'group',
	attrs: { id: jid.split('@')[0], subject: 'Benchmark', creation: '1750000000', addressing_mode: 'lid' },
	content: members.map((index, position) => ({
		tag: 'participant',
		attrs: { jid: lidOf(index), phone_number: pnOf(index), ...(position % 50 ? {} : { type: 'admin' }) }
	}))
})

/** A direct message as the server sends it. */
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

/** What others need to start a session with this account. */
export const bundleOf = ({ generateSignalPubKey }, creds) => ({
	registrationId: creds.registrationId,
	identityKey: generateSignalPubKey(creds.signedIdentityKey.public),
	signedPreKey: {
		keyId: creds.signedPreKey.keyId,
		publicKey: generateSignalPubKey(creds.signedPreKey.keyPair.public),
		signature: creds.signedPreKey.signature
	}
})

export const makePerson = (baileys, index) => {
	const creds = baileys.initAuthCreds()
	const lid = lidOf(index)
	const pn = pnOf(index)
	creds.me = { id: pn, lid, name: 'Benchmark' }
	const keys = baileys.addTransactionCapability(memoryStore(), logger, { maxCommitRetries: 1, delayBetweenTriesMs: 0 })
	const signal = baileys.DEFAULT_CONNECTION_CONFIG.makeSignalRepository({ creds, keys }, logger)
	return { creds, keys, signal, lid, pn, bundle: bundleOf(baileys, creds) }
}

/** Two people who have both written to each other, so that neither sends pre-key messages any more. */
export const makeChat = async (baileys, first, second) => {
	const alice = makePerson(baileys, first)
	const bob = makePerson(baileys, second)
	await alice.signal.injectE2ESession({ jid: bob.lid, session: bob.bundle })
	for (const [from, to] of [
		[alice, bob],
		[bob, alice]
	]) {
		const message = await from.signal.encryptMessage({ jid: to.lid, data: Buffer.from('hello') })
		await to.signal.decryptMessage({ jid: from.lid, ...message })
	}

	return { alice, bob }
}
