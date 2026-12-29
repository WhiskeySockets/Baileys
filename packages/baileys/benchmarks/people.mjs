// Accounts with real Signal keys, for both ends of a conversation.
import { logger } from './library.mjs'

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
