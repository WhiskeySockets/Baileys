import { describe, expect, it } from '@jest/globals'
import { decrypt, processPreKeyBundle, type SessionStore } from 'libsignal'
import P from 'pino'
import { makeLibSignalRepository } from '../../Signal/libsignal'
import type { SignalDataSet, SignalKeyStore } from '../../Types'
import { addTransactionCapability, initAuthCreds } from '../../Utils/auth-utils'
import { Curve, generateSignalPubKey } from '../../Utils/crypto'
import { decryptMessageNode } from '../../Utils/decode-wa-message'
import { encodeBigEndian, encodeWAMessage } from '../../Utils/generics'
import { takeHandshakeTurn, withHandshakeRoom } from '../../Utils/handshake-turns'
import { parseAndInjectE2ESessions, xmppPreKey, xmppSignedPreKey } from '../../Utils/signal'
import type { BinaryNode } from '../../WABinary'

const logger = P({ level: 'silent' })
const pass = () => new Promise<void>(resolve => setImmediate(resolve))
const userOf = (i: number) => String(100000000000 + i)

const makeParty = (jid: string) => {
	const rows = new Map<string, unknown>()
	const store = {
		get: async (type: string, ids: string[]) =>
			Object.fromEntries(ids.filter(id => rows.has(`${type}:${id}`)).map(id => [id, rows.get(`${type}:${id}`)])),
		set: async (data: SignalDataSet) => {
			for (const [type, entries] of Object.entries(data)) {
				for (const [id, value] of Object.entries(entries)) {
					if (value === null) rows.delete(`${type}:${id}`)
					else rows.set(`${type}:${id}`, value)
				}
			}
		}
	} as unknown as SignalKeyStore
	const creds = initAuthCreds()
	const keys = addTransactionCapability(store, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 0 })
	return { jid, creds, keys, rows, repository: makeLibSignalRepository({ creds, keys }, logger) }
}

type Party = ReturnType<typeof makeParty>

const makePreKey = async (party: Party, id: number) => {
	const pair = Curve.generateKeyPair()
	await party.keys.set({ 'pre-key': { [id]: pair } })
	return pair
}

/** the entry of `party` in the answer to a key query */
const keysOf = async (party: Party): Promise<BinaryNode> => ({
	tag: 'user',
	attrs: { jid: party.jid },
	content: [
		{ tag: 'registration', attrs: {}, content: encodeBigEndian(party.creds.registrationId) },
		{ tag: 'identity', attrs: {}, content: party.creds.signedIdentityKey.public },
		xmppPreKey(await makePreKey(party, 1), 1),
		xmppSignedPreKey(party.creds.signedPreKey)
	]
})
const answer = (users: BinaryNode[]): BinaryNode => ({
	tag: 'iq',
	attrs: {},
	content: [{ tag: 'list', attrs: {}, content: users }]
})

/** sets up a session from `from` to `to` */
const connect = async (from: Party, to: Party, preKeyId: number) => {
	const { signedIdentityKey, signedPreKey, registrationId } = to.creds
	const preKey = await makePreKey(to, preKeyId)
	await from.repository.injectE2ESession({
		jid: to.jid,
		session: {
			registrationId,
			identityKey: generateSignalPubKey(signedIdentityKey.public),
			preKey: { keyId: preKeyId, publicKey: generateSignalPubKey(preKey.public) },
			signedPreKey: {
				keyId: signedPreKey.keyId,
				publicKey: generateSignalPubKey(signedPreKey.keyPair.public),
				signature: signedPreKey.signature
			}
		}
	})
}

const write = (from: Party, to: Party, text: string) =>
	from.repository.encryptMessage({ jid: to.jid, data: Buffer.from(text) })
const read = async (to: Party, from: Party, message: Awaited<ReturnType<typeof write>>) =>
	Buffer.from(await to.repository.decryptMessage({ jid: from.jid, ...message })).toString()

const strangers = (count: number, offset = 1_000) =>
	Array.from({ length: count }, (_, i) => makeParty(`${userOf(offset + i)}@lid`))

/** counts how often the event loop went on while `work` ran */
const passesDuring = async (work: () => Promise<unknown>) => {
	let passes = 0
	let next = setImmediate(function count() {
		passes++
		next = setImmediate(count)
	})
	try {
		await work()
	} finally {
		clearImmediate(next)
	}

	return passes
}

describe('the installed libsignal', () => {
	// an older one ignores the option without an error, and then nothing waits for its turn
	it('calls beforeHandshake before it starts a session', async () => {
		const { signedIdentityKey, signedPreKey, registrationId } = initAuthCreds()
		const saved: unknown[] = []
		const store: SessionStore = {
			getLocalIdentity: () => ({ identityKeyPair: signedIdentityKey, registrationId }),
			loadSession: () => undefined,
			loadIdentity: () => undefined,
			loadPreKey: () => undefined,
			loadSignedPreKey: () => signedPreKey,
			commit: writes => void saved.push(writes)
		}
		const beforeHandshake = async () => {
			throw new Error('was asked')
		}

		const address = { name: userOf(1), deviceId: 0 }
		const bundle = {
			registrationId,
			identityKey: generateSignalPubKey(signedIdentityKey.public),
			signedPreKey: {
				keyId: signedPreKey.keyId,
				publicKey: generateSignalPubKey(signedPreKey.keyPair.public),
				signature: signedPreKey.signature
			}
		}
		await expect(processPreKeyBundle(store, address, bundle, { beforeHandshake })).rejects.toThrow('was asked')

		const [me, contact] = [1, 2].map(i => makeParty(`${userOf(i)}@lid`)) as [Party, Party]
		await connect(contact, me, 1)
		const { type, ciphertext } = await write(contact, me, 'hello')
		await expect(decrypt(store, address, { type, ciphertext }, { beforeHandshake })).rejects.toThrow('was asked')
		expect(saved).toEqual([])
	})
})

describe('starting many sessions at once', () => {
	it('lets the event loop go on while the sessions of a large group are set up', async () => {
		const me = makeParty(`${userOf(1)}@lid`)
		const members = strangers(80)
		const node = answer(await Promise.all(members.map(keysOf)))
		expect(await passesDuring(() => parseAndInjectE2ESessions(node, me.repository, true))).toBeGreaterThan(1)
		for (const { jid } of members) expect((await me.repository.validateSession(jid)).exists).toBe(true)
	})

	it('lets the event loop go on while the first messages of many contacts are decrypted', async () => {
		const me = makeParty(`${userOf(1)}@lid`)
		const contacts = strangers(80)
		const messages: Awaited<ReturnType<typeof write>>[] = []
		for (const [i, contact] of contacts.entries()) {
			await connect(contact, me, i + 1)
			messages.push(await write(contact, me, `hello ${i}`))
		}

		await pass()
		const texts: string[] = []
		const readAll = () =>
			Promise.all(messages.map(async (message, i) => (texts[i] = await read(me, contacts[i]!, message))))
		expect(await passesDuring(readAll)).toBeGreaterThan(1)
		expect(texts).toEqual(contacts.map((_, i) => `hello ${i}`))
	})

	it('does not hold up chats that have a session already', async () => {
		const [me, friend, newFriend] = [1, 2, 3].map(i => makeParty(`${userOf(i)}@lid`)) as [Party, Party, Party]
		await connect(me, friend, 1)
		expect(await read(friend, me, await write(me, friend, 'hi'))).toBe('hi')
		expect(await read(me, friend, await write(friend, me, 'hi yourself'))).toBe('hi yourself')
		const reply = await write(friend, me, 'how are you?')
		await connect(newFriend, me, 1)
		expect(await read(me, newFriend, await write(newFriend, me, 'hello'))).toBe('hello')
		// we have not answered yet, so this one could start a session too
		const again = await write(newFriend, me, 'are you there?')
		expect(again.type).toBe('pkmsg')

		const members = await Promise.all(strangers(60).map(keysOf))
		let isDone = false
		// the account's own large group, and other accounts
		const setUps = Promise.all([
			parseAndInjectE2ESessions(answer(members), me.repository, true),
			...members.slice(0, 20).map(async (member, i) => {
				await parseAndInjectE2ESessions(answer([member]), makeParty(`${userOf(100 + i)}@lid`).repository, true)
			})
		]).then(() => (isDone = true))

		const passes = await passesDuring(async () => {
			expect(await read(me, friend, reply)).toBe('how are you?')
			expect(await read(me, newFriend, again)).toBe('are you there?')
			expect((await write(me, friend, 'fine')).type).toBe('msg')
		})
		expect(passes).toBe(0)
		expect(isDone).toBe(false)
		await setUps
	})

	it('holds no lock while a setup waits', async () => {
		const [me, contact] = [1, 2].map(i => makeParty(`${userOf(i)}@lid`)) as [Party, Party]
		const node = answer([await keysOf(contact)])
		// other accounts are ahead, for a pass of the event loop each
		const others = Promise.all(
			Array.from({ length: 10 }, async () => {
				await takeHandshakeTurn({})
				const until = performance.now() + 9
				while (performance.now() < until);
			})
		)
		const setUp = parseAndInjectE2ESessions(node, me.repository, true)
		await pass()
		const id = `${userOf(2)}_1.0`
		const passes = await passesDuring(() =>
			me.keys.transactWith({ records: [{ type: 'session', id }] }, async () => {
				expect(me.rows.has(`session:${id}`)).toBe(false)
			})
		)
		expect(passes).toBe(0)
		await Promise.all([others, setUp])
		expect(me.rows.has(`session:${id}`)).toBe(true)
	})

	it('sets the session up under the LID that became known while it waited', async () => {
		const me = makeParty(`${userOf(1)}@lid`)
		const pn = '15550001111@s.whatsapp.net'
		const lid = `${userOf(2)}@lid`
		const node = answer([{ ...(await keysOf(makeParty(lid))), attrs: { jid: pn } }])
		// other accounts are ahead, for a pass of the event loop each
		const others = Promise.all(
			Array.from({ length: 5 }, async () => {
				await takeHandshakeTurn({})
				const until = performance.now() + 9
				while (performance.now() < until);
			})
		)
		const setUp = parseAndInjectE2ESessions(node, me.repository, true)
		await pass()
		await me.repository.migrateSession(pn, lid)
		await me.repository.lidMapping.storeLIDPNMappings([{ lid, pn }])
		await Promise.all([others, setUp])
		expect((await me.repository.encryptMessage({ jid: pn, data: Buffer.from('hi') })).type).toBe('pkmsg')
	})

	it('asks the server for all LIDs at once, also while many other messages are in work', async () => {
		const me = makeParty(`${userOf(1)}@lid`)
		const contacts = strangers(20)
		let answerLookups!: () => void
		const answered = new Promise<void>(resolve => (answerLookups = resolve))
		const asked: string[] = []
		const repository = makeLibSignalRepository(me, logger, async pns => {
			asked.push(...pns)
			await answered
			return pns.map(pn => ({ pn, lid: `${pn.split('@')[0]}@lid` }))
		})
		const messages: ReturnType<typeof decryptMessageNode>[] = []
		for (const [i, contact] of contacts.entries()) {
			await connect(contact, me, i + 1)
			const data = encodeWAMessage({ conversation: `hello ${i}` })
			const { type, ciphertext } = await contact.repository.encryptMessage({ jid: me.jid, data })
			const from = contact.jid.replace('lid', 's.whatsapp.net')
			const content = [{ tag: 'enc', attrs: { v: '2', type }, content: ciphertext }]
			const stanza = { tag: 'message', attrs: { id: `${i}`, from, type: 'text', t: '1' }, content }
			messages.push(decryptMessageNode(stanza, `${userOf(0)}@s.whatsapp.net`, me.jid, repository, logger))
		}

		let finishOthers!: () => void
		const finished = new Promise<void>(resolve => (finishOthers = resolve))
		const others = Array.from({ length: 64 }, () => withHandshakeRoom({}, () => finished))
		const all = Promise.all(messages.map(message => message.decrypt()))
		for (let i = 0; i < 3; i++) await pass()
		expect(asked).toHaveLength(20)
		answerLookups()
		await all
		expect(messages.map(({ fullMessage }) => fullMessage.message?.conversation)).toEqual(
			contacts.map((_, i) => `hello ${i}`)
		)
		finishOthers()
		await Promise.all(others)
	})

	it('keeps the messages of a contact in order, also when the first one has to wait', async () => {
		const [me, contact] = [1, 2].map(i => makeParty(`${userOf(i)}@lid`)) as [Party, Party]
		await connect(contact, me, 1)
		const messages = [
			await write(contact, me, 'one'),
			await write(contact, me, 'two'),
			await write(contact, me, 'three')
		]
		const others = strangers(30)
		const setUps = Promise.all(
			(await Promise.all(others.map(keysOf))).map((user, i) =>
				parseAndInjectE2ESessions(answer([user]), others[(i + 1) % 30]!.repository, true)
			)
		)
		const texts: string[] = []
		await Promise.all(messages.map(async message => texts.push(await read(me, contact, message))))
		expect(texts).toEqual(['one', 'two', 'three'])
		await setUps
	})

	it('finishes when both sides start at once, while sessions are deleted and other accounts wait', async () => {
		const parties = strangers(12)
		let preKeyId = 1
		const talk = async (from: Party, to: Party) => {
			await connect(from, to, preKeyId++)
			// `to` can have deleted the session, or both have set one up: only that everything finishes counts
			return read(to, from, await write(from, to, `from ${from.jid}`)).catch(() => 'unreadable')
		}

		const all = parties.flatMap((party, i) => {
			const next = parties[(i + 1) % parties.length]!
			return [talk(party, next), talk(next, party), party.repository.deleteSession([next.jid])]
		})
		const results = await Promise.all(all)
		expect(results.filter(text => text === 'unreadable').length).toBeLessThan(parties.length)
	})
})
