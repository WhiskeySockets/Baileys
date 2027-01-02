import { encodeBigEndian } from '../../Utils/generics'
import { inboundDecryptions } from '../../Utils/inbound-decryption'
import { askForKeys, isNewerThan, keyRequests, seeIdentity } from '../../Utils/key-requests'
import { parseAndInjectE2ESessions, xmppPreKey, xmppSignedPreKey } from '../../Utils/signal'
import type { BinaryNode } from '../../WABinary'
import { type Bundle, bytes, openInMemory } from '../TestUtils/signal-side'

const ME = '9111:5@lid'
const PEER = '9222:3@lid'

type Account = ReturnType<typeof openInMemory>

/** A device of the contact. Each has its own identity, as after a new registration. */
const openPeer = () => openInMemory(false, '222:3@s.whatsapp.net', PEER)

const answerWith = async (peer: Account): Promise<BinaryNode> => {
	const { preKeyId, preKey }: Bundle = await peer.bundle()
	const { registrationId, signedIdentityKey, signedPreKey } = peer.creds
	const content = [
		{ tag: 'registration', attrs: {}, content: encodeBigEndian(registrationId) },
		{ tag: 'identity', attrs: {}, content: signedIdentityKey.public },
		xmppPreKey({ public: bytes(preKey), private: Buffer.alloc(32) }, preKeyId),
		xmppSignedPreKey(signedPreKey)
	]
	return {
		tag: 'iq',
		attrs: {},
		content: [{ tag: 'list', attrs: {}, content: [{ tag: 'user', attrs: { jid: PEER }, content }] }]
	}
}

/** Asks for the keys. The answer has those that `peer` has now, and comes with `arrive`. */
const request = async (me: Account, peer: Account) => {
	const node = await answerWith(peer)
	let arrive!: () => void
	const answer = askForKeys(me.creds, () => new Promise<BinaryNode>(resolve => (arrive = () => resolve(node))))
	return async (onlyIfMissing: boolean) => {
		arrive()
		await parseAndInjectE2ESessions(await answer, me.repository, onlyIfMissing)
	}
}

/** The peer starts a session with a message to us. */
const writeToMe = async (peer: Account, me: Account, isOffline = false) => {
	const { type, data } = await peer.encrypt(ME, 'hi', await me.bundle())
	const message = { jid: PEER, type, ciphertext: bytes(data) }
	inboundDecryptions.set(message, { isLeftToNextSocket: () => false, isOffline })
	await me.repository.decryptMessage(message)
}

const canRead = async (peer: Account, me: Account) =>
	peer.decrypt(ME, await me.encrypt(PEER, 'hello')).then(
		text => text === 'hello',
		() => false
	)

describe.each([
	['one address per name', false],
	['LID layout', true]
])('keys that are older than the session (%s)', (_, lidLayout) => {
	const open = () => ({ me: openInMemory(lidLayout), before: openPeer(), after: openPeer() })

	it.each([true, false])('keep the session that a message has started since (only if missing: %s)', async missing => {
		const { me, before, after } = open()
		const finish = await request(me, before)
		await writeToMe(after, me)
		await finish(missing)
		expect(await canRead(after, me)).toBe(true)
	})

	it.each([true, false])('keep the session of a later answer (only if missing: %s)', async missing => {
		const { me, before, after } = open()
		const first = await request(me, before)
		const second = await request(me, after)
		await second(missing)
		await first(missing)
		expect(await canRead(after, me)).toBe(true)
	})

	it.each([true, false])('do not stop a later answer (only if missing: %s)', async missing => {
		const { me, before, after } = open()
		const first = await request(me, before)
		const second = await request(me, after)
		await first(missing)
		await second(missing)
		expect(await canRead(after, me)).toBe(true)
	})

	it('replace a session from before the request', async () => {
		const { me, before, after } = open()
		await writeToMe(before, me)
		await (
			await request(me, after)
		)(false)
		expect(await canRead(after, me)).toBe(true)
	})

	it('replace the session of a message that was sent while we were offline', async () => {
		const { me, before, after } = open()
		const finish = await request(me, after)
		await writeToMe(before, me, true)
		await finish(true)
		expect(await canRead(after, me)).toBe(true)
	})
})

describe('requests for keys', () => {
	it('are forgotten when they fail or the answer has been used', async () => {
		const creds = {}
		const identity = Buffer.alloc(32, 1)
		const ask = async () => ({ tag: 'iq', attrs: {} }) as BinaryNode
		const answer = await askForKeys(creds, ask)
		const first = keyRequests.get(answer)!
		await expect(askForKeys(creds, () => Promise.reject(new Error('timed out')))).rejects.toThrow('timed out')
		seeIdentity(creds, identity)
		expect(isNewerThan(first, identity)).toBe(true)

		await parseAndInjectE2ESessions(answer, openInMemory().repository)
		expect(keyRequests.has(answer)).toBe(false)
		expect(isNewerThan(first, identity)).toBe(false)
		// nothing is noted without a request
		seeIdentity(creds, identity)
		expect(isNewerThan(first, identity)).toBe(false)
	})
})
